// zod schema -> JSON Schema for the OpenAPI document, using zod 4's own exporter.
//
// OpenAPI 3.1 uses JSON Schema 2020-12 as its schema language, so the exporter's output goes in
// as it is (no 3.0-style `nullable`). A schema the exporter cannot express (a Date, a bigint, a
// transform on the output side, a custom check) never fails the document: that part becomes an
// empty schema marked `"x-unrepresentable": "<zod type>"`, and the rest of the schema is kept.
import { z } from 'zod';

export type JsonObject = Record<string, unknown>;

/** zod types the exporter has no JSON Schema for. */
const UNREPRESENTABLE = new Set([
  'bigint',
  'custom',
  'date',
  'function',
  'map',
  'nan',
  'never',
  'promise',
  'set',
  'symbol',
  'transform',
  'undefined',
  'void',
]);

export interface Converted {
  /** A schema, or a `$ref` into `components.schemas` when the schema refers to itself. */
  schema: JsonObject;
  /** Parts that could not be represented, or a whole-schema failure; empty when all was exact. */
  problems: string[];
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Component names allow letters, digits, `.`, `-` and `_` only. */
export const componentName = (raw: string): string => raw.replace(/[^A-Za-z0-9._-]+/g, '_');

function collectMarks(node: unknown, found: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectMarks(item, found);
  } else if (isObject(node)) {
    const mark = node['x-unrepresentable'];
    if (typeof mark === 'string') found.add(mark);
    for (const value of Object.values(node)) collectMarks(value, found);
  }
}

function rewriteRefs(node: unknown, rewrite: (ref: string) => string): void {
  if (Array.isArray(node)) {
    for (const item of node) rewriteRefs(item, rewrite);
  } else if (isObject(node)) {
    if (typeof node.$ref === 'string') node.$ref = rewrite(node.$ref);
    for (const value of Object.values(node)) rewriteRefs(value, rewrite);
  }
}

/**
 * Converts one schema. `io` is `input` for what a caller sends and `output` for what the handler
 * returns. Definitions the exporter shares or recurses through are moved into `components` under
 * `<name>_<key>`, so a `$ref` is always valid inside the finished document.
 */
export function convert(
  schema: z.ZodType,
  io: 'input' | 'output',
  name: string,
  components: Record<string, JsonObject>
): Converted {
  let json: JsonObject;
  try {
    json = z.toJSONSchema(schema, {
      target: 'draft-2020-12',
      io,
      unrepresentable: 'any',
      override: ctx => {
        // z.number().int() carries the safe-integer range; every integer has it, so it is noise.
        if (ctx.jsonSchema.type === 'integer') {
          if (ctx.jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete ctx.jsonSchema.maximum;
          if (ctx.jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete ctx.jsonSchema.minimum;
        }
        const type = (ctx.zodSchema as { _zod?: { def?: { type?: string } } })._zod?.def?.type;
        if (type && UNREPRESENTABLE.has(type) && Object.keys(ctx.jsonSchema).length === 0) {
          ctx.jsonSchema['x-unrepresentable'] = type;
        }
      },
    }) as JsonObject;
  } catch (error) {
    // Nothing is known about the shape, so say so instead of leaving the operation undocumented.
    const message = error instanceof Error ? error.message : String(error);
    return {
      schema: { 'x-unrepresentable': 'error', description: `Could not be described: ${message}` },
      problems: [`${name}: ${message}`],
    };
  }

  const defs = isObject(json.$defs) ? json.$defs : {};
  delete json.$defs;
  delete json.$schema;

  const base = componentName(name);
  const rootName = `${base}_Root`;
  let rootUsed = false;
  const rewrite = (ref: string): string => {
    if (ref === '#') {
      rootUsed = true;
      return `#/components/schemas/${rootName}`;
    }
    const match = /^#\/\$defs\/(.+)$/.exec(ref);
    return match ? `#/components/schemas/${base}_${componentName(match[1])}` : ref;
  };
  rewriteRefs(json, rewrite);
  for (const [key, def] of Object.entries(defs)) {
    if (!isObject(def)) continue;
    rewriteRefs(def, rewrite);
    components[`${base}_${componentName(key)}`] = def;
  }

  const marks = new Set<string>();
  collectMarks(json, marks);
  for (const def of Object.values(defs)) collectMarks(def, marks);
  const problems = [...marks].map(type => `${name}: a ${type} schema has no JSON Schema form`);

  if (rootUsed) {
    components[rootName] = json;
    return { schema: { $ref: `#/components/schemas/${rootName}` }, problems };
  }
  return { schema: json, problems };
}
