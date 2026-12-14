// A stand-in identity provider and helpers for the admin API suites. The identity module is named
// `auth` so it looks like the real provider to the kit; it reads who is calling from two headers.
import {
  createStack,
  defineModule,
  forbidden,
  unauthenticated,
  type IdentityCapability,
  type IdentityUser,
  type KitLogger,
  type ModuleDefinition,
  type Stack,
  type StackProcess,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import queueDb from '../index.js';

export const roles = {
  owner: ['*'],
  operator: ['jobs:read', 'jobs:manage'],
  viewer: ['jobs:read'],
  member: [] as string[],
  nobody: [] as string[],
};

const base = {
  version: '1.0.0',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api', 'worker'] },
};

/** Header values for a caller: `x-test-user` and `x-test-role`. */
export const operator = { user: 'u-op|op@example.test|Op', role: 'operator' };
export const viewer = { user: 'u-view|view@example.test|View', role: 'viewer' };
export const nobody = { user: 'u-none|none@example.test|None', role: 'nobody' };
/** Any signed-in user whose platform role is the default, optionally with an organization role. */
export const plainUser = { user: 'u-plain|plain@example.test|Plain', role: 'user' };
export type Caller = { user: string; role: string; orgRole?: string };

function readUser(value: unknown): IdentityUser | null {
  if (typeof value !== 'string') return null;
  const [id, email, name] = value.split('|');
  return id && email ? { id, email, name: name || null } : null;
}

const identityModule = defineModule({
  manifest: {
    ...base,
    name: 'auth',
    kind: 'feature',
    description: 'Identity stand-in for tests.',
    provides: ['identity'],
  },
  setup(ctx) {
    const identity: IdentityCapability = {
      get(req) {
        const user = readUser(req.headers['x-test-user']);
        return { isAuthenticated: user !== null, user };
      },
      require(req) {
        const user = readUser(req.headers['x-test-user']);
        if (!user) throw unauthenticated();
        return { isAuthenticated: true, user };
      },
      getUser: async () => null,
      getUsers: async () => [],
      getRole: req => {
        const role = req.headers['x-test-role'];
        return typeof role === 'string' ? role : null;
      },
    };
    ctx.provide('identity', identity);
  },
});

// Tenancy stand-in: the organization role comes from `x-test-org-role`, so a test can make a
// caller an organization owner or member independently of their platform role.
const tenantModule = defineModule({
  manifest: {
    ...base,
    name: 'orgs',
    kind: 'feature',
    description: 'Tenancy stand-in for tests.',
    provides: ['tenant'],
  },
  setup(ctx) {
    const get = (req: { headers: Record<string, unknown> }) => {
      const role = req.headers['x-test-org-role'];
      return typeof role === 'string' ? { orgId: 'org-1', role } : null;
    };
    ctx.provide('tenant', {
      get,
      require(req: any) {
        const found = get(req);
        if (!found) throw forbidden();
        return found;
      },
    } as any);
  },
});

/** A worker-side processor whose outcome the test chooses. */
export const probe = { fail: true, ran: [] as string[] };

const probeModule = defineModule({
  manifest: { ...base, name: 'probe', kind: 'feature', description: 'Runs probe jobs.' },
  setup(ctx) {
    ctx.worker('probe.work', async job => {
      if (probe.fail) throw new Error('probe says no');
      probe.ran.push(job.id);
    });
  },
});

export interface Logged {
  level: string;
  message: string;
}

export function captureLogger(into: Logged[]): KitLogger {
  const at = (level: string) => (message: string) => {
    into.push({ level, message });
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

export async function boot(options: {
  process: StackProcess;
  port: number;
  identity?: boolean;
  tenant?: boolean;
  logger?: KitLogger;
}): Promise<Stack> {
  const modules: ModuleDefinition[] = [queueDb];
  if (options.identity !== false) modules.push(identityModule);
  if (options.tenant) modules.push(tenantModule);
  if (options.process === 'worker') modules.push(probeModule);
  const stack = await createStack({
    process: options.process,
    modules,
    db,
    roles,
    logger: options.logger,
    env: {
      DATABASE_URL: process.env.DATABASE_URL,
      QUEUE_DB_POLL_MS: '20',
      QUEUE_DB_IDLE_POLL_MS: '20',
    },
  });
  await stack.listen(options.port);
  return stack;
}

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
export const handle = db.createDb(url);
export const testDb = handle.db;

export type NewJob = Partial<typeof jobs.$inferInsert>;

let counter = 0;

/** Inserts one row exactly as given; the defaults are those of a plain pending job. */
export async function seed(job: NewJob = {}): Promise<string> {
  const id = job.id ?? `job-${String(++counter).padStart(6, '0')}`;
  await testDb.insert(jobs).values({
    id,
    name: 'test.job',
    payload: { n: counter },
    status: 'pending',
    runAt: new Date(),
    ...job,
  });
  return id;
}

export async function clean(): Promise<void> {
  await testDb.delete(jobs);
  probe.fail = true;
  probe.ran.length = 0;
}

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function waitFor<T>(
  check: () => T | undefined | false | Promise<T | undefined | false>,
  timeoutMs = 10_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await check();
    if (found) return found;
    if (Date.now() > deadline) throw new Error('Timed out waiting for condition');
    await sleep(20);
  }
}

export interface Reply {
  status: number;
  body: any;
}

export async function call(
  port: number,
  method: string,
  path: string,
  options: { as?: Caller; headers?: Record<string, string> } = {}
): Promise<Reply> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.as) {
    headers['x-test-user'] = options.as.user;
    headers['x-test-role'] = options.as.role;
    if (options.as.orgRole) headers['x-test-org-role'] = options.as.orgRole;
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/queue-db${path}`, {
    method,
    headers,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** What the web shell reads to decide which panels to show. */
export async function session(port: number, as: Caller): Promise<Reply> {
  const response = await fetch(`http://127.0.0.1:${port}/api/stack/session`, {
    headers: {
      'x-test-user': as.user,
      'x-test-role': as.role,
      ...(as.orgRole ? { 'x-test-org-role': as.orgRole } : {}),
    },
  });
  return { status: response.status, body: await response.json() };
}
