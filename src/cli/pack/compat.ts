// Contract compatibility between two versions of a module (docs/spec/contract.md, "Compatibility").
// Contracts are loaded with jiti and their zod schemas compared through zod's JSON Schema export:
// a request schema must still accept everything the old one accepted, and a response or event
// schema must only ever produce what the old one promised.
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';
import { z } from 'zod';

type Js = Record<string, any>;

interface RouteLike {
  method?: string;
  path?: string;
  params?: unknown;
  query?: unknown;
  body?: unknown;
  response?: unknown;
}
export interface ContractLike {
  routes: Record<string, RouteLike>;
  events: Record<string, unknown>;
}

const SHIM = `export const defineContract = c => c;\n`;

function resolveFromHere(specifier: string): string | undefined {
  try {
    return fileURLToPath(import.meta.resolve(specifier));
  } catch {
    return undefined;
  }
}

/**
 * Loads `<dir>/contract/index.ts`. `zod` resolves to this package's copy; `@morojs/client/contract`
 * to the real package when it can be found, else to an identity `defineContract` (the route table
 * is data, so comparing it does not need the real function).
 */
export async function loadContract(
  dir: string,
  scratch: string
): Promise<ContractLike | undefined> {
  const entry = join(dir, 'contract/index.ts');
  if (!existsSync(entry)) return undefined;
  const alias: Record<string, string> = {};
  const zod = resolveFromHere('zod');
  if (zod) alias.zod = zod;
  const client = resolveFromHere('@morojs/client/contract');
  if (client) alias['@morojs/client/contract'] = client;
  else {
    const shim = join(scratch, 'client-contract-shim.mjs');
    await mkdir(scratch, { recursive: true });
    await writeFile(shim, SHIM);
    alias['@morojs/client/contract'] = shim;
  }
  const jiti = createJiti(import.meta.url, {
    alias,
    fsCache: false,
    moduleCache: false,
    interopDefault: false,
  });
  const mod = await jiti.import<Record<string, any>>(entry);
  const found = mod.contract ?? mod.default;
  if (!found || typeof found !== 'object' || typeof found.routes !== 'object') {
    throw new Error(
      'contract/index.ts does not export a contract (expected `export const contract = defineContract({ … })`)'
    );
  }
  return { routes: found.routes ?? {}, events: found.events ?? {} };
}

/** Writes payload files under `root` (used to load a published version's contract). */
export async function writePayloadFiles(
  root: string,
  files: readonly { path: string; content: string }[]
): Promise<void> {
  for (const f of files) {
    const target = join(root, f.path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, f.content);
  }
}

function jsonSchema(value: unknown, io: 'input' | 'output'): Js | undefined {
  if (value === undefined || value === null) return undefined;
  try {
    return z.toJSONSchema(value as z.ZodType, { io, unrepresentable: 'any', cycles: 'ref' }) as Js;
  } catch {
    return undefined;
  }
}

const MAX_DEPTH = 24;

interface Ctx {
  mode: 'request' | 'response';
  root: { acc: Js; val: Js };
  problems: string[];
}

function deref(node: Js, root: Js): Js {
  let cur = node;
  for (let i = 0; i < 10 && typeof cur.$ref === 'string'; i++) {
    const m = /^#\/\$defs\/(.+)$/.exec(cur.$ref);
    const target = m ? (root.$defs as Js | undefined)?.[m[1]] : cur.$ref === '#' ? root : undefined;
    if (!target) break;
    cur = target;
  }
  return cur;
}

const typeSet = (s: Js): Set<string> | undefined => {
  if (s.type === undefined) return undefined;
  const list = Array.isArray(s.type) ? s.type : [s.type];
  return new Set(list as string[]);
};
const typeOk = (v: string, acc: Set<string>): boolean =>
  acc.has(v) || (v === 'integer' && acc.has('number'));
const literals = (s: Js): unknown[] | undefined =>
  Array.isArray(s.enum) ? s.enum : 'const' in s ? [s.const] : undefined;
const branches = (s: Js): Js[] | undefined => s.anyOf ?? s.oneOf;
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Records every way `val` can produce something that `acc` rejects. */
function accepts(acc: Js, val: Js, path: string, ctx: Ctx, depth = 0): void {
  if (depth > MAX_DEPTH) return;
  acc = deref(acc, ctx.root.acc);
  val = deref(val, ctx.root.val);
  const here = path === '' ? 'the value' : path;
  const note = (message: string): void => void ctx.problems.push(`${here}: ${message}`);

  const valBranches = branches(val);
  if (valBranches) {
    for (const b of valBranches) accepts(acc, b, path, ctx, depth + 1);
    return;
  }
  const accBranches = branches(acc);
  if (accBranches) {
    const fits = accBranches.some(b => {
      const probe: Ctx = { ...ctx, problems: [] };
      accepts(b, val, path, probe, depth + 1);
      return probe.problems.length === 0;
    });
    if (!fits) note('no longer matches any of the variants it matched before');
    return;
  }

  const accLit = literals(acc);
  const valLit = literals(val);
  if (accLit) {
    if (!valLit) note('is now restricted to a fixed set of values');
    else {
      const extra = valLit.filter(v => !accLit.some(a => same(a, v)));
      if (extra.length > 0) {
        note(
          ctx.mode === 'request'
            ? `no longer accepts ${extra.map(x => JSON.stringify(x)).join(', ')}`
            : `can now be ${extra.map(x => JSON.stringify(x)).join(', ')}`
        );
      }
    }
  }

  const accTypes = typeSet(acc);
  const valTypes = typeSet(val);
  if (accTypes) {
    if (!valTypes && !valLit) note(`type changed to ${[...accTypes].join(' | ')}`);
    else if (valTypes) {
      const bad = [...valTypes].filter(v => !typeOk(v, accTypes));
      if (bad.length > 0) {
        note(`type changed from ${[...valTypes].join(' | ')} to ${[...accTypes].join(' | ')}`);
        return;
      }
    }
  } else if (valTypes && ctx.mode === 'request') {
    // The new request schema accepts anything: wider, which is fine.
  }

  const isObject = (valTypes?.has('object') ?? false) || val.properties !== undefined;
  if (
    isObject &&
    (acc.properties !== undefined || acc.required !== undefined || ctx.mode === 'response')
  ) {
    const accProps: Js = acc.properties ?? {};
    const valProps: Js = val.properties ?? {};
    const accReq: string[] = acc.required ?? [];
    const valReq: string[] = val.required ?? [];
    if (ctx.mode === 'request') {
      for (const k of accReq) {
        if (!valReq.includes(k)) {
          note(
            k in valProps ? `field "${k}" is now required` : `field "${k}" was added as required`
          );
        }
      }
      for (const k of Object.keys(valProps)) {
        if (!(k in accProps)) {
          if (acc.additionalProperties === false) {
            note(`field "${k}" was removed and is now rejected`);
          }
        } else accepts(accProps[k], valProps[k], path ? `${path}.${k}` : k, ctx, depth + 1);
      }
    } else {
      for (const k of Object.keys(accProps)) {
        if (!(k in valProps)) {
          note(`field "${k}" was removed`);
        } else {
          if (accReq.includes(k) && !valReq.includes(k)) note(`field "${k}" is now optional`);
          accepts(accProps[k], valProps[k], path ? `${path}.${k}` : k, ctx, depth + 1);
        }
      }
    }
  }

  if (acc.items && !Array.isArray(acc.items) && val.items && !Array.isArray(val.items)) {
    accepts(acc.items, val.items, `${path}[]`, ctx, depth + 1);
  }
  const narrower = (
    key: string,
    tighter: (a: number, v: number) => boolean,
    dflt: number
  ): void => {
    if (typeof acc[key] === 'number' && tighter(acc[key], val[key] ?? dflt)) {
      note(`${key} changed from ${String(val[key] ?? 'none')} to ${String(acc[key])}`);
    }
  };
  for (const key of ['minLength', 'minItems', 'minimum', 'exclusiveMinimum', 'minProperties'])
    narrower(key, (a, v) => a > v, -Infinity);
  for (const key of ['maxLength', 'maxItems', 'maximum', 'exclusiveMaximum', 'maxProperties'])
    narrower(key, (a, v) => a < v, Infinity);
  for (const key of ['pattern', 'format']) {
    if (acc[key] !== undefined && acc[key] !== val[key]) {
      note(`${key} changed from ${String(val[key] ?? 'none')} to ${String(acc[key])}`);
    }
  }
}

function compare(
  oldSchema: Js | undefined,
  newSchema: Js | undefined,
  mode: 'request' | 'response',
  label: string
): string[] {
  if (mode === 'request') {
    if (!newSchema) return [];
    const val = oldSchema ?? { type: 'object', properties: {} };
    const ctx: Ctx = { mode, root: { acc: newSchema, val }, problems: [] };
    accepts(newSchema, val, '', ctx);
    return ctx.problems.map(p => `${label}: ${p}`);
  }
  if (!oldSchema) return [];
  if (!newSchema) return [`${label}: removed`];
  const ctx: Ctx = { mode, root: { acc: oldSchema, val: newSchema }, problems: [] };
  accepts(oldSchema, newSchema, '', ctx);
  return ctx.problems.map(p => `${label}: ${p}`);
}

/** Every way the new contract breaks callers or consumers of the old one. */
export function compareContracts(before: ContractLike, after: ContractLike): string[] {
  const out: string[] = [];
  for (const [id, old] of Object.entries(before.routes)) {
    const now = after.routes[id];
    if (!now) {
      out.push(`route ${id} (${old.method} ${old.path}) was removed`);
      continue;
    }
    if (old.method !== now.method)
      out.push(`route ${id}: method changed from ${old.method} to ${now.method}`);
    if (old.path !== now.path)
      out.push(`route ${id}: path changed from ${old.path} to ${now.path}`);
    for (const part of ['params', 'query', 'body'] as const) {
      out.push(
        ...compare(
          jsonSchema(old[part], 'input'),
          jsonSchema(now[part], 'input'),
          'request',
          `route ${id} ${part}`
        )
      );
    }
    out.push(
      ...compare(
        jsonSchema(old.response, 'output'),
        jsonSchema(now.response, 'output'),
        'response',
        `route ${id} response`
      )
    );
  }
  for (const [name, schema] of Object.entries(before.events)) {
    if (!(name in after.events)) {
      out.push(`event ${name} was removed`);
      continue;
    }
    out.push(
      ...compare(
        jsonSchema(schema, 'output'),
        jsonSchema(after.events[name], 'output'),
        'response',
        `event ${name} payload`
      )
    );
  }
  return out;
}
