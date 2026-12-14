// Boot-time planning: validate manifests, drop modules this process does not run, check
// capabilities, order modules, and validate env. Every function collects problems rather than
// stopping at the first, so a misconfigured project sees all of them in one run.
import type { CapabilityName } from './capabilities.js';
import { KIT_ENV_KEYS, normaliseKitEnv } from './env-keys.js';
import { parseManifest, type Manifest, type StackProcess } from './manifest.js';
import { isModuleDefinition, type ModuleDefinition } from './module.js';

/** Built by the kit itself, so they are always available to every module. */
export const KIT_CAPABILITIES: readonly CapabilityName[] = ['db', 'queue', 'events'];

export interface PlannedModule {
  definition: ModuleDefinition;
  manifest: Manifest;
}

export class StackBootError extends Error {
  readonly problems: string[];
  constructor(title: string, problems: string[]) {
    super(`${title}:\n${problems.map(p => `  - ${p}`).join('\n')}`);
    this.name = 'StackBootError';
    this.problems = problems;
  }
}

/** Step 1: validate every manifest. */
export function loadModules(definitions: readonly ModuleDefinition[]): PlannedModule[] {
  const problems: string[] = [];
  const all: PlannedModule[] = [];
  const seen = new Set<string>();
  for (const definition of definitions) {
    if (!isModuleDefinition(definition)) {
      problems.push('a value in `modules` was not created with defineModule()');
      continue;
    }
    try {
      const manifest = parseManifest(definition.manifest);
      if (seen.has(manifest.name)) problems.push(`module "${manifest.name}" is listed twice`);
      seen.add(manifest.name);
      all.push({ definition, manifest });
    } catch (err) {
      problems.push((err as Error).message);
    }
  }
  if (problems.length > 0) throw new StackBootError('Invalid modules', problems);
  return all;
}

/** Step 2: keep the modules that run in any of the given processes. */
export function runningIn(
  all: readonly PlannedModule[],
  processes: readonly StackProcess[]
): PlannedModule[] {
  return all.filter(m => m.manifest.server.runs.some(r => processes.includes(r)));
}

/** Step 3: exactly one provider per capability, every `requires` satisfied. */
export function checkCapabilities(
  all: readonly PlannedModule[],
  running: readonly PlannedModule[],
  process: StackProcess
): Map<CapabilityName, string> {
  const problems: string[] = [];
  const providers = new Map<CapabilityName, string>();
  for (const m of running) {
    for (const cap of m.manifest.provides) {
      const other = providers.get(cap);
      if (other) {
        problems.push(
          `capability "${cap}" is provided by both "${other}" and "${m.manifest.name}"; install only one`
        );
      } else providers.set(cap, m.manifest.name);
    }
  }
  if (providers.has('events')) {
    problems.push(
      `module "${providers.get('events')}" provides "events", which the kit builds itself`
    );
  }
  for (const m of running) {
    for (const cap of m.manifest.requires) {
      if (KIT_CAPABILITIES.includes(cap) || providers.has(cap)) continue;
      const elsewhere = all
        .filter(o => o.manifest.provides.includes(cap) && !running.includes(o))
        .map(o => o.manifest.name);
      const hint =
        elsewhere.length > 0
          ? `; ${elsewhere.map(n => `"${n}"`).join(', ')} provides it but does not run in the ${process} process`
          : '';
      problems.push(
        `module "${m.manifest.name}" requires "${cap}", but no installed module provides it${hint}`
      );
    }
  }
  if (problems.length > 0) throw new StackBootError('Capability resolution failed', problems);
  return providers;
}

/** Step 4: a provider is set up before the modules that require (or optionally use) it. */
export function orderModules(
  running: readonly PlannedModule[],
  providers: ReadonlyMap<CapabilityName, string>
): PlannedModule[] {
  const sorted = [...running].sort((a, b) => a.manifest.name.localeCompare(b.manifest.name));
  const byName = new Map(sorted.map(m => [m.manifest.name, m]));
  const after = new Map<string, Set<string>>(); // module -> modules that must come first
  for (const m of sorted) {
    const deps = new Set<string>();
    for (const cap of [...m.manifest.requires, ...m.manifest.optional]) {
      const provider = providers.get(cap);
      if (provider && provider !== m.manifest.name) deps.add(provider);
    }
    after.set(m.manifest.name, deps);
  }

  const ordered: PlannedModule[] = [];
  const done = new Set<string>();
  while (ordered.length < sorted.length) {
    const next = sorted.find(
      m => !done.has(m.manifest.name) && [...after.get(m.manifest.name)!].every(d => done.has(d))
    );
    if (!next) {
      const stuck = sorted.filter(m => !done.has(m.manifest.name)).map(m => m.manifest.name);
      throw new StackBootError('Module dependency cycle', [findCycle(stuck, after).join(' -> ')]);
    }
    done.add(next.manifest.name);
    ordered.push(byName.get(next.manifest.name)!);
  }
  return ordered;
}

function findCycle(stuck: string[], after: Map<string, Set<string>>): string[] {
  const inStuck = new Set(stuck);
  const path: string[] = [];
  let cur = stuck[0];
  // Every stuck module waits on another stuck module, so walking those edges must loop.
  while (!path.includes(cur)) {
    path.push(cur);
    cur = [...after.get(cur)!].find(d => inStuck.has(d))!;
  }
  return [...path.slice(path.indexOf(cur)), cur];
}

export type Env = Record<string, string | undefined>;

/** Step 5: required keys present, defaults applied. Returns each module's own env. */
export function resolveEnv(
  order: readonly PlannedModule[],
  env: Env
): Map<string, Record<string, string>> {
  const problems: string[] = [];
  const result = new Map<string, Record<string, string>>();
  if (!env.DATABASE_URL)
    problems.push('env DATABASE_URL is not set (the kit creates the database from it)');
  const kitEnv: Record<string, string> = {};
  for (const [key, def] of Object.entries(KIT_ENV_KEYS)) {
    const checked = normaliseKitEnv(key, env[key] ? (env[key] as string) : def.default);
    if ('error' in checked) problems.push(checked.error);
    else kitEnv[key] = checked.value;
  }
  for (const m of order) {
    const own: Record<string, string> = { ...kitEnv };
    for (const [key, entry] of Object.entries(m.manifest.env)) {
      const value = env[key] !== undefined && env[key] !== '' ? env[key] : entry.default;
      if (value !== undefined) own[key] = value;
      else if (entry.required) {
        problems.push(
          `module "${m.manifest.name}" needs env ${key}${entry.description ? ` (${entry.description})` : ''}`
        );
      }
    }
    result.set(m.manifest.name, own);
  }
  if (problems.length > 0) throw new StackBootError('Environment is incomplete', problems);
  return result;
}

const isPlain = (v: unknown): v is object =>
  typeof v === 'object' &&
  v !== null &&
  (Array.isArray(v) || [Object.prototype, null].includes(Object.getPrototypeOf(v)));

function deepFreeze<T>(value: T, seen = new Set<unknown>()): T {
  if (!isPlain(value) || seen.has(value)) return value;
  seen.add(value);
  for (const child of Object.values(value)) deepFreeze(child, seen);
  return Object.freeze(value);
}

const EMPTY_OPTIONS: Readonly<Record<string, never>> = Object.freeze({});

/**
 * Step 5b: every module's `config.modules` entry parsed with its schema. Every failure is
 * collected into one error. Returns the parsed options by module name.
 */
export function resolveOptions(
  all: readonly PlannedModule[],
  config: { modules?: Record<string, unknown> } | undefined
): Map<string, unknown> {
  const problems: string[] = [];
  const entries = config?.modules;
  if (entries !== undefined && (entries === null || typeof entries !== 'object')) {
    throw new StackBootError('Invalid module options', ['config.modules must be an object']);
  }
  const installed = all.map(m => m.manifest.name);
  for (const key of Object.keys(entries ?? {})) {
    if (!installed.includes(key)) {
      problems.push(
        `config.modules names "${key}", which is not an installed module (installed: ${installed.join(', ') || 'none'})`
      );
    } else if (!all.find(m => m.manifest.name === key)!.definition.options) {
      problems.push(`config.modules names "${key}", which declares no options`);
    }
  }
  const result = new Map<string, unknown>();
  for (const m of all) {
    const name = m.manifest.name;
    const schema = m.definition.options;
    if (!schema) {
      result.set(name, EMPTY_OPTIONS);
      continue;
    }
    const given = entries && Object.prototype.hasOwnProperty.call(entries, name);
    const parsed = schema.safeParse(given ? entries![name] : undefined);
    if (parsed.success) {
      result.set(name, deepFreeze(parsed.data ?? EMPTY_OPTIONS));
      continue;
    }
    const where = `config.modules.${name}`;
    if (!given) {
      // Nothing configured and the schema does not accept `undefined`: say which options are
      // missing, found by offering an empty object.
      const probe = schema.safeParse({});
      const missing = probe.success
        ? []
        : probe.error.issues.map(i => ({ path: i.path.map(String).join('.'), message: i.message }));
      if (probe.success || missing.length === 0 || missing.every(m => m.path === '')) {
        problems.push(
          `module "${name}" needs options: set ${where} in stack.config.ts (${probe.success ? 'an empty object {} uses the defaults' : parsed.error.issues[0]?.message})`
        );
      } else {
        for (const m of missing) {
          problems.push(
            `module "${name}" option "${m.path}" is required: set it under ${where} in stack.config.ts (${m.message})`
          );
        }
      }
      continue;
    }
    for (const issue of parsed.error.issues) {
      const path = issue.path.map(String).join('.');
      problems.push(
        `module "${name}" option ${path ? `"${path}"` : '(the whole value)'}: ${issue.message}`
      );
    }
  }
  if (problems.length > 0) throw new StackBootError('Invalid module options', problems);
  return result;
}
