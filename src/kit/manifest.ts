// The `module.json` schema; see docs/spec/module-manifest.md.
import { z } from 'zod';
import { KIT_ENV_KEYS } from './env-keys.js';
import { CAPABILITY_NAMES, type CapabilityName } from './capabilities.js';

export type StackProcess = 'api' | 'worker' | 'realtime';
export const STACK_PROCESSES: readonly StackProcess[] = ['api', 'worker', 'realtime'];

const capabilityName = z.enum(CAPABILITY_NAMES as [CapabilityName, ...CapabilityName[]]);
const processName = z.enum(STACK_PROCESSES as [StackProcess, ...StackProcess[]]);
const permissionName = z
  .string()
  .regex(/^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/, 'must look like "<resource>:<action>"');
const npmDeps = z.record(z.string(), z.string());

// The kit itself serves /api/stack/* and /api/health*, so a module cannot own those prefixes.
const RESERVED_MODULE_NAMES: readonly string[] = ['stack', 'health', 'api'];

// The manifest has two readings of one shape. Authoring (`pack`, `registry build`) is strict, so
// a mistyped key is caught where it is written. Everything that only consumes a manifest (the
// kit at boot, the CLI reading a registry payload or an installed module) is tolerant: a key a
// newer kit added is kept as it is and ignored, so a newer registry never breaks this one.
export type WebLayout = 'app' | 'auth' | 'bare';

// The one place the two readings differ: nested objects and the manifest itself are either
// strict (unknown keys are errors) or loose (unknown keys are kept and ignored).
function shapeFor(strict: boolean) {
  const obj = <T extends z.ZodRawShape>(fields: T) =>
    strict ? z.object(fields).strict() : z.looseObject(fields);
  const envEntry = obj({
    default: z.string().optional(),
    description: z.string().optional(),
    secret: z.boolean().optional(),
    generate: z.boolean().optional(),
    required: z.boolean().optional(),
  });

  const service = obj({
    image: z.string().min(1),
    port: z.number().int().positive(),
    env: z.record(z.string(), z.string()).optional(),
    healthcheck: z.string().optional(),
    // The env var the connection string is published under, mapped to its template.
    publishes: z.record(z.string(), z.string()).optional(),
  });

  // Page files and the register file live under the module's own web/ folder.
  const webFile = z
    .string()
    .regex(/^\.\/web\/.+/, 'must be a relative path starting with "./web/"');

  const webRoute = z.union([
    webFile,
    obj({ page: webFile, layout: z.enum(['app', 'auth', 'bare']).optional() }),
  ]);

  const webTarget = obj({
    register: webFile.optional(),
    routes: z
      .record(z.string(), webRoute)
      .superRefine((routes, ctx) => {
        for (const key of Object.keys(routes)) {
          if (!key.startsWith('/')) {
            ctx.addIssue({
              code: 'custom',
              path: [key],
              message: `route key "${key}" must be a URL path starting with "/"`,
            });
          }
        }
      })
      .optional(),
  });

  return {
    $schema: z.string().optional(),
    name: z
      .string()
      .regex(
        /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/,
        'must be kebab-case (lowercase letters, digits, "-")'
      ),
    version: z
      .string()
      .regex(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/, 'must be a semver version'),
    kind: z.enum(['feature', 'provider']),
    slot: capabilityName.optional(),
    // A plain-language name for people; `name` stays the id. Required to publish (see `pack`).
    title: z
      .string()
      .min(1)
      .max(40, 'must be at most 40 characters')
      .regex(/^[^\r\n]+$/, 'must be one line')
      .optional(),
    description: z.string().min(1),
    stacks: z.string().min(1),
    provides: z.array(capabilityName).default([]),
    requires: z.array(capabilityName).default([]),
    optional: z.array(capabilityName).default([]),
    databases: z.array(z.enum(['postgres', 'mysql', 'sqlite'])).optional(),
    env: z
      .record(z.string().regex(/^[A-Z][A-Z0-9_]*$/, 'env keys are UPPER_SNAKE_CASE'), envEntry)
      .default({}),
    permissions: z.array(permissionName).default([]),
    // Permissions that only a platform role can grant; an organization role never reaches them.
    platformPermissions: z.array(permissionName).default([]),
    // Starting grants for this module's permissions; the project's role map still owns the result.
    defaultRoles: z
      .record(
        z.string().regex(/^[a-z][a-z0-9]*(-[a-z0-9]+)*$/, 'role names are lower-case kebab'),
        z.array(z.string())
      )
      .optional(),
    dependencies: obj({
      contract: npmDeps.optional(),
      server: npmDeps.optional(),
      web: npmDeps.optional(),
      host: npmDeps.optional(),
    }).optional(),
    server: obj({
      entry: z.string().optional(),
      tables: z.string().optional(),
      runs: z.array(processName).min(1).default(['api', 'worker', 'realtime']),
    }).default({ runs: ['api', 'worker', 'realtime'] }),
    web: z.record(z.string(), webTarget).optional(),
    services: z.record(z.string(), service).optional(),
    publisher: z.string().min(1),
    license: z.string().min(1),
  };
}

const crossFields = (m: Record<string, unknown>, ctx: z.RefinementCtx) => {
  for (const p of crossFieldProblems(m)) ctx.addIssue({ code: 'custom', ...p });
};

/** The strict reading: unknown keys are errors. Used by `pack` and `registry build`. */
export const manifestSchema = z.object(shapeFor(true)).strict().superRefine(crossFields);

/** The tolerant reading: unknown keys are kept and ignored; known keys are still validated. */
export const tolerantManifestSchema = z.looseObject(shapeFor(false)).superRefine(crossFields);

interface Problem {
  path: (string | number)[];
  message: string;
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];

/**
 * Rules that span fields. Tolerant of malformed input, because `parseManifest` also runs it when
 * the field-level checks failed, so one error reports everything wrong at once.
 */
function crossFieldProblems(m: Record<string, unknown>): Problem[] {
  const out: Problem[] = [];
  if (typeof m.name === 'string' && RESERVED_MODULE_NAMES.includes(m.name)) {
    out.push({
      path: ['name'],
      message: `"${m.name}" is reserved: the kit serves routes under /api/stack and /api/health`,
    });
  }
  const provides = strings(m.provides);
  if (m.kind === 'provider') {
    if (typeof m.slot !== 'string') {
      out.push({ path: ['slot'], message: 'providers must declare a slot' });
    } else if (CAPABILITY_NAMES.includes(m.slot as CapabilityName) && !provides.includes(m.slot)) {
      out.push({ path: ['provides'], message: `must include the slot "${m.slot}"` });
    }
  } else if (m.kind === 'feature' && m.slot !== undefined) {
    out.push({ path: ['slot'], message: 'only providers declare a slot' });
  }
  const overlap = (a: string, b: string) => {
    const inB = strings(m[b]);
    for (const n of strings(m[a])) {
      if (inB.includes(n)) out.push({ path: [b], message: `"${n}" is also listed in ${a}` });
    }
  };
  overlap('requires', 'optional');
  overlap('provides', 'requires');
  overlap('provides', 'optional');
  if (m.defaultRoles && typeof m.defaultRoles === 'object' && !Array.isArray(m.defaultRoles)) {
    const platformOnly = strings(m.platformPermissions);
    const declared = [...strings(m.permissions), ...platformOnly];
    if (declared.length === 0) {
      out.push({
        path: ['defaultRoles'],
        message:
          'defaultRoles needs permissions or platformPermissions: the manifest declares none',
      });
    } else {
      for (const [role, list] of Object.entries(m.defaultRoles)) {
        for (const permission of strings(list)) {
          if (permission !== '*' && !declared.includes(permission)) {
            out.push({
              path: ['defaultRoles', role],
              message: `"${permission}" is not a permission this manifest declares (use "*" or one of permissions or platformPermissions)`,
            });
          }
        }
      }
    }
  }
  const inPlatform = strings(m.platformPermissions);
  for (const n of strings(m.permissions)) {
    if (inPlatform.includes(n)) {
      out.push({
        path: ['platformPermissions'],
        message: `"${n}" is also listed in permissions; a permission is either per organization or platform-wide`,
      });
    }
  }
  if (m.env && typeof m.env === 'object') {
    for (const key of Object.keys(m.env)) {
      if (key in KIT_ENV_KEYS) {
        out.push({
          path: ['env', key],
          message: `${key} is provided by the kit to every module; remove it from env`,
        });
      } else if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
        out.push({ path: ['env', key], message: 'env keys are UPPER_SNAKE_CASE' });
      }
    }
  }
  return out;
}

export type Manifest = z.infer<typeof manifestSchema>;

/**
 * Validates a `module.json` value. Throws one error listing every problem. Unknown keys are
 * ignored unless `strict` is set, which authoring tools use to catch typos.
 */
export function parseManifest(value: unknown, options: { strict?: boolean } = {}): Manifest {
  const result = (options.strict ? manifestSchema : tolerantManifestSchema).safeParse(value);
  if (result.success) return result.data as Manifest;
  const name =
    value && typeof value === 'object' && typeof (value as any).name === 'string'
      ? ` "${(value as any).name}"`
      : '';
  const problems: Problem[] = result.error.issues.map(i => ({
    path: i.path as (string | number)[],
    message: i.message,
  }));
  // Field-level failures stop zod's own cross-field pass; run it here so nothing is hidden.
  if (value && typeof value === 'object') {
    problems.push(...crossFieldProblems(value as Record<string, unknown>));
  }
  const lines = problems.map(
    p => `  - ${p.path.length > 0 ? p.path.join('.') : '(manifest)'}: ${p.message}`
  );
  throw new Error(`Invalid module manifest${name}:\n${lines.join('\n')}`);
}

/** Every web route of the `next` front end with the union form resolved, sorted by path. */
export function normalizeWebRoutes(
  manifest: Manifest
): { path: string; page: string; layout: WebLayout }[] {
  const routes = manifest.web?.next?.routes ?? {};
  return Object.entries(routes)
    .map(([path, route]) =>
      typeof route === 'string'
        ? { path, page: route, layout: 'app' as const }
        : { path, page: route.page, layout: route.layout ?? ('app' as const) }
    )
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}
