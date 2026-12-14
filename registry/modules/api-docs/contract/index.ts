import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

// Turns the OpenAPI document into what the reference page draws: modules, operations and flat
// schema rows. Plain TypeScript (one file with the contract: a contract folder cannot import its own files with a .js extension in the web build), tested by the module's server suite.

type Json = Record<string, unknown>;

export type Auth = 'required' | 'optional' | 'public';

/** One line of a schema table. `depth` is how far inside objects and arrays the field sits. */
export interface SchemaRow {
  name: string;
  depth: number;
  type: string;
  required: boolean;
  description?: string;
  /** Limits and formats, such as `min length 1` or `default "open"`. */
  notes: string[];
}

export interface ParameterRow extends SchemaRow {
  in: 'path' | 'query' | 'header' | 'cookie';
}

export interface OperationView {
  id: string;
  method: string;
  path: string;
  summary: string;
  auth: Auth;
  permission?: string;
  parameters: ParameterRow[];
  /** Rows of the request body, or null when the route takes none. */
  body: SchemaRow[] | null;
  /** Rows of the `data` the route returns, or null when its response is not described. */
  response: SchemaRow[] | null;
}

export interface ModuleView {
  /** The module's name, which is also the anchor. */
  id: string;
  title: string;
  operations: OperationView[];
}

export interface ReferenceView {
  title: string;
  version: string;
  description?: string;
  servers: { url: string; description?: string }[];
  modules: ModuleView[];
  operationCount: number;
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

const MAX_DEPTH = 6;

function resolveRef(doc: Json, ref: string): Json | undefined {
  if (!ref.startsWith('#/')) return undefined;
  let node: unknown = doc;
  for (const part of ref.slice(2).split('/')) {
    if (!isObject(node)) return undefined;
    node = node[part.replace(/~1/g, '/').replace(/~0/g, '~')];
  }
  return isObject(node) ? node : undefined;
}

const quote = (value: unknown): string =>
  typeof value === 'string' ? JSON.stringify(value) : String(JSON.stringify(value));

/** The short name of a type: `string`, `string | null`, `array of integer`, `enum "a" | "b"`. */
export function typeLabel(schema: unknown, doc: Json, seen: readonly string[] = []): string {
  if (!isObject(schema)) return 'any';
  if (typeof schema.$ref === 'string') {
    if (seen.includes(schema.$ref)) return 'recursive';
    const target = resolveRef(doc, schema.$ref);
    return target
      ? typeLabel(target, doc, [...seen, schema.$ref])
      : (schema.$ref.split('/').pop() ?? 'object');
  }
  const mark = text(schema['x-unrepresentable']);
  if (mark) return `not representable (${mark})`;
  if (Array.isArray(schema.enum)) return `enum ${schema.enum.map(quote).join(' | ')}`;
  if ('const' in schema) return `const ${quote(schema.const)}`;
  for (const key of ['anyOf', 'oneOf'] as const) {
    const alternatives = asArray(schema[key]);
    if (alternatives.length > 0) {
      return [...new Set(alternatives.map(a => typeLabel(a, doc, seen)))].join(' | ');
    }
  }
  const allOf = asArray(schema.allOf);
  if (allOf.length > 0) return allOf.map(a => typeLabel(a, doc, seen)).join(' & ');
  const type = schema.type;
  if (Array.isArray(type)) return type.map(String).join(' | ');
  if (type === 'array') return `array of ${typeLabel(schema.items, doc, seen)}`;
  if (typeof type === 'string') {
    const format = text(schema.format);
    return format ? `${type} (${format})` : type;
  }
  return isObject(schema.properties) ? 'object' : 'any';
}

function notesOf(schema: Json): string[] {
  const notes: string[] = [];
  const add = (label: string, key: string) => {
    if (schema[key] !== undefined) notes.push(`${label} ${quote(schema[key])}`);
  };
  add('min length', 'minLength');
  add('max length', 'maxLength');
  add('min', 'minimum');
  add('max', 'maximum');
  add('min items', 'minItems');
  add('max items', 'maxItems');
  add('pattern', 'pattern');
  add('default', 'default');
  return notes;
}

/** Follows `$ref` and merges `allOf`, so the caller sees the schema's own properties. */
function flatten(
  schema: unknown,
  doc: Json,
  seen: readonly string[]
): { schema: Json; seen: string[] } {
  let current: unknown = schema;
  const trail = [...seen];
  for (let hop = 0; hop < 8 && isObject(current); hop += 1) {
    if (typeof current.$ref === 'string') {
      if (trail.includes(current.$ref)) return { schema: current, seen: trail };
      trail.push(current.$ref);
      const target = resolveRef(doc, current.$ref);
      if (!target) return { schema: current, seen: trail };
      current = target;
      continue;
    }
    const allOf = asArray(current.allOf);
    if (allOf.length > 0 && !isObject(current.properties)) {
      const merged: Json = { type: 'object', properties: {}, required: [] };
      for (const part of allOf) {
        const inner = flatten(part, doc, trail).schema;
        Object.assign(
          merged.properties as Json,
          isObject(inner.properties) ? inner.properties : {}
        );
        (merged.required as unknown[]).push(...asArray(inner.required));
      }
      return { schema: merged, seen: trail };
    }
    break;
  }
  return { schema: isObject(current) ? current : {}, seen: trail };
}

function rowsOf(
  schema: unknown,
  doc: Json,
  depth: number,
  seen: readonly string[],
  out: SchemaRow[]
): void {
  if (depth > MAX_DEPTH) return;
  const flat = flatten(schema, doc, seen);
  const properties = isObject(flat.schema.properties) ? flat.schema.properties : null;
  if (properties) {
    const required = asArray(flat.schema.required);
    for (const [name, property] of Object.entries(properties)) {
      const own = flatten(property, doc, flat.seen).schema;
      out.push({
        name,
        depth,
        type: typeLabel(property, doc, flat.seen),
        required: required.includes(name),
        description:
          text(own.description) ?? (isObject(property) ? text(property.description) : undefined),
        notes: notesOf(own),
      });
      rowsOf(property, doc, depth + 1, flat.seen, out);
    }
    return;
  }
  // An array of objects shows the object's fields one level in, under the array row.
  if (flat.schema.type === 'array' && flat.schema.items !== undefined) {
    const item = flatten(flat.schema.items, doc, flat.seen);
    if (isObject(item.schema.properties)) rowsOf(flat.schema.items, doc, depth, flat.seen, out);
  }
}

/** Rows for a whole schema; a schema that is not an object is one row named `(value)`. */
export function schemaRows(schema: unknown, doc: Json): SchemaRow[] {
  const flat = flatten(schema, doc, []);
  if (isObject(flat.schema.properties)) {
    const rows: SchemaRow[] = [];
    rowsOf(schema, doc, 0, [], rows);
    return rows;
  }
  const rows: SchemaRow[] = [
    {
      name: '(value)',
      depth: 0,
      type: typeLabel(schema, doc),
      required: true,
      description: text(flat.schema.description),
      notes: notesOf(flat.schema),
    },
  ];
  rowsOf(schema, doc, 1, [], rows);
  return rows;
}

function jsonSchemaOf(content: unknown): unknown {
  if (!isObject(content)) return undefined;
  const json = content['application/json'];
  return isObject(json) ? json.schema : undefined;
}

/** The `data` part of the success envelope, or undefined when the route describes none. */
function dataSchema(operation: Json): unknown {
  const ok = isObject(operation.responses) ? operation.responses['200'] : undefined;
  const schema = isObject(ok) ? jsonSchemaOf(ok.content) : undefined;
  if (!isObject(schema)) return undefined;
  for (const part of asArray(schema.allOf)) {
    if (isObject(part) && isObject(part.properties) && 'data' in part.properties) {
      return part.properties.data;
    }
  }
  return undefined;
}

const METHODS = ['get', 'post', 'put', 'patch', 'delete'];

export function buildReference(document: unknown): ReferenceView {
  const doc: Json = isObject(document) ? document : {};
  const info = isObject(doc.info) ? doc.info : {};
  const paths = isObject(doc.paths) ? doc.paths : {};
  const tags = asArray(doc.tags).filter(isObject);

  const byModule = new Map<string, ModuleView>();
  const moduleFor = (id: string, title: string): ModuleView => {
    let found = byModule.get(id);
    if (!found) {
      found = { id, title, operations: [] };
      byModule.set(id, found);
    }
    return found;
  };
  // Tags give the order and the titles; a module with no tag entry is added when it is met.
  for (const tag of tags) {
    const name = text(tag.name);
    if (name) moduleFor(text(tag['x-module']) ?? name, name);
  }

  let operationCount = 0;
  for (const [path, item] of Object.entries(paths)) {
    if (!isObject(item)) continue;
    for (const method of METHODS) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      const moduleId = text(operation['x-module']) ?? text(asArray(operation.tags)[0]) ?? 'api';
      const mod = moduleFor(moduleId, text(asArray(operation.tags)[0]) ?? moduleId);

      const parameters: ParameterRow[] = [];
      for (const raw of asArray(operation.parameters)) {
        const parameter =
          isObject(raw) && typeof raw.$ref === 'string' ? resolveRef(doc, raw.$ref) : raw;
        if (!isObject(parameter)) continue;
        const location = parameter.in;
        if (
          location !== 'path' &&
          location !== 'query' &&
          location !== 'header' &&
          location !== 'cookie'
        )
          continue;
        const schema = flatten(parameter.schema, doc, []).schema;
        parameters.push({
          name: String(parameter.name),
          in: location,
          depth: 0,
          type: typeLabel(parameter.schema, doc),
          required: parameter.required === true,
          description: text(parameter.description) ?? text(schema.description),
          notes: notesOf(schema),
        });
      }

      const bodyContent = isObject(operation.requestBody)
        ? operation.requestBody.content
        : undefined;
      const bodySchema = jsonSchemaOf(bodyContent);
      const response = dataSchema(operation);
      const auth = operation['x-auth'];
      mod.operations.push({
        id: text(operation.operationId) ?? `${method} ${path}`,
        method: method.toUpperCase(),
        path,
        summary: text(operation.summary) ?? '',
        auth: auth === 'required' || auth === 'optional' || auth === 'public' ? auth : 'public',
        permission: text(operation['x-permission']),
        parameters,
        body: bodySchema === undefined ? null : schemaRows(bodySchema, doc),
        response: response === undefined ? null : schemaRows(response, doc),
      });
      operationCount += 1;
    }
  }

  return {
    title: text(info.title) ?? 'API',
    version: text(info.version) ?? '',
    description: text(info.description),
    servers: asArray(doc.servers)
      .filter(isObject)
      .map(s => ({ url: String(s.url), description: text(s.description) })),
    modules: [...byModule.values()].filter(m => m.operations.length > 0),
    operationCount,
  };
}

// ---- the contract ------------------------------------------------------------------------

const JsonObject = z.record(z.string(), z.unknown());

/**
 * The OpenAPI 3.1 document the module generates. Only the parts the reference page reads are
 * typed; schemas stay open objects because they are JSON Schema, not this module's own shapes.
 */
export const OpenApiDocument = z.looseObject({
  openapi: z.string(),
  info: z.looseObject({
    title: z.string(),
    version: z.string(),
    description: z.string().optional(),
  }),
  servers: z
    .array(z.looseObject({ url: z.string(), description: z.string().optional() }))
    .optional(),
  tags: z.array(z.looseObject({ name: z.string(), description: z.string().optional() })).optional(),
  paths: z.record(z.string(), JsonObject),
  components: JsonObject.optional(),
});

export const contract = defineContract({
  module: 'api-docs',
  routes: {
    // The same document `GET /api/api-docs/openapi.json` serves bare, wrapped in the response
    // envelope so the typed client can read it. Who may call it is the module's `access` option,
    // which the server applies when it registers the route, so the contract states no `auth`
    // that a project's configuration could contradict.
    getDocument: {
      method: 'GET',
      path: '/document',
      auth: 'public',
      response: OpenApiDocument,
    },
  },
});
