// Test-only helpers: a stand-in identity provider and tenant provider (uploads must not depend on
// the real auth and tenancy modules), a subscriber that records events, and a real storage-local
// in a temporary folder. Everything else, the database, the queue and the engine, is real.
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  type StackRequest,
  type StorageCapability,
  type TenantContext,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import { files, usage } from '@stack/db/schema/uploads';
import queueDb from '../../../queue-db/server/index.js';
import storageLocal from '../../../storage-local/server/index.js';
import manifest from '../../module.json' with { type: 'json' };
import uploads from '../index.js';

// The grants the module suggests, as a project's role map would have them after `gen`.
export const roles: Record<string, string[]> = {
  ...manifest.defaultRoles,
  owner: ['*'],
};

const base = {
  version: '1.0.0',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api', 'worker'] },
};

/** The `x-test-user` header value that signs a user in. */
export const signIn = (id: string, email = `${id}@example.test`): string => `${id}|${email}`;

function parseUser(req: StackRequest): IdentityUser | null {
  const value = req.headers['x-test-user'];
  if (typeof value !== 'string') return null;
  const [id, email] = value.split('|');
  return id && email ? { id, email, name: null } : null;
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
        const user = parseUser(req);
        return { isAuthenticated: user !== null, user };
      },
      require(req) {
        const user = parseUser(req);
        if (!user) throw unauthenticated();
        return { isAuthenticated: true, user };
      },
      getUser: async () => null,
      getUsers: async () => [],
    };
    ctx.provide('identity', identity);
  },
});

/** Resolves the organization from `x-test-org` and the caller's role in it from `x-test-role`. */
const tenantModule = defineModule({
  manifest: {
    ...base,
    name: 'orgs-test',
    kind: 'feature',
    description: 'Tenant stand-in for tests.',
    provides: ['tenant'],
  },
  setup(ctx) {
    const resolved = new WeakMap<object, TenantContext | null>();
    ctx.provide('tenant', {
      get: req => resolved.get(req) ?? null,
      require(req) {
        const current = resolved.get(req) ?? null;
        if (!current) throw forbidden();
        return current;
      },
    });
    ctx.middleware((req, _res, next) => {
      const orgId = req.headers['x-test-org'];
      const role = req.headers['x-test-role'];
      resolved.set(
        req,
        typeof orgId === 'string'
          ? { orgId, role: typeof role === 'string' ? role : 'owner' }
          : null
      );
      next();
    });
  },
});

export interface Received {
  name: string;
  payload: Record<string, unknown>;
}
export const received: Received[] = [];

const probeModule = defineModule({
  manifest: { ...base, name: 'probe', kind: 'feature', description: 'Records events.' },
  setup(ctx) {
    for (const name of ['uploads.file.created', 'uploads.file.deleted']) {
      ctx.on(name, event => {
        received.push({ name: event.name, payload: event.payload as Record<string, unknown> });
      });
    }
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

export const makeStorageDir = (): Promise<string> => mkdtemp(join(tmpdir(), 'uploads-test-'));
export const removeDir = (dir: string): Promise<void> => rm(dir, { recursive: true, force: true });

/** The storage keys currently held in a storage-local folder. */
export async function storedKeys(dir: string): Promise<string[]> {
  try {
    return (await readdir(join(dir, 'objects', 'uploads'))).map(name => `uploads/${name}`);
  } catch {
    return [];
  }
}

export interface BootOptions {
  process: StackProcess;
  port: number;
  /** The folder storage-local keeps files in. */
  storageDir: string;
  /** Install the tenant stand-in: files belong to the organization. */
  tenant?: boolean;
  roles?: Record<string, string[]>;
  /** The app's `stack.config.ts`, e.g. `{ modules: { uploads: { maxFileBytes: 100 } } }`. */
  config?: { modules?: Record<string, unknown> };
  logger?: KitLogger;
  /** Replaces the storage capability's methods after boot (to make storage fail). */
  moro?: Record<string, unknown>;
}

export interface Booted {
  stack: Stack;
  /** The real storage-local capability, which a test may patch to make a call fail. */
  storage: StorageCapability;
}

export async function boot(options: BootOptions): Promise<Booted> {
  const modules: ModuleDefinition[] = [identityModule, queueDb, storageLocal, uploads];
  if (options.tenant) modules.push(tenantModule);
  if (options.process === 'worker') modules.push(probeModule);
  const stack = await createStack({
    process: options.process,
    modules,
    db,
    roles: options.roles ?? roles,
    config: options.config,
    logger: options.logger,
    moro: options.moro as never,
    env: {
      DATABASE_URL: process.env.DATABASE_URL,
      APP_URL: `http://127.0.0.1:${options.port}`,
      QUEUE_DB_POLL_MS: '20',
      QUEUE_DB_IDLE_POLL_MS: '20',
      STORAGE_LOCAL_DIR: options.storageDir,
      STORAGE_LOCAL_SECRET: 'test-secret-test-secret',
    },
  });
  await stack.listen(options.port);
  return { stack, storage: stack.capabilities.storage as Booted['storage'] };
}

// ---- database and http --------------------------------------------------------------------

const url = process.env.DATABASE_URL;
if (!url) throw new Error('DATABASE_URL is required');
export const handle = db.createDb(url);
export const testDb = handle.db;

export async function clean(): Promise<void> {
  await testDb.delete(files);
  await testDb.delete(usage);
  await testDb.delete(jobs);
  received.length = 0;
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

/** Waits until the worker has finished every job in the table. */
export async function drain(): Promise<void> {
  await waitFor(async () => {
    const rows = await testDb.select({ status: jobs.status }).from(jobs);
    return rows.every(r => r.status === 'done' || r.status === 'failed') || undefined;
  });
}

export interface Reply {
  status: number;
  body: any;
}

export interface CallOptions {
  user?: string;
  org?: string;
  role?: string;
  /** Raw bytes for an upload. */
  bytes?: Uint8Array | string;
  /** Sent as the Content-Type of the upload. */
  contentType?: string;
}

export async function call(
  port: number,
  method: string,
  path: string,
  options: CallOptions = {}
): Promise<Reply> {
  const headers: Record<string, string> = {};
  if (options.user) headers['x-test-user'] = options.user;
  if (options.org) headers['x-test-org'] = options.org;
  if (options.role) headers['x-test-role'] = options.role;
  if (options.bytes !== undefined) {
    headers['content-type'] = options.contentType ?? 'application/octet-stream';
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/uploads${path}`, {
    method,
    headers,
    body: options.bytes as never,
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

/** Uploads bytes the way the page does: PUT with the name and type in the query. */
export function upload(
  port: number,
  bytes: Uint8Array | string,
  options: { name?: string; type?: string; user?: string; org?: string; role?: string } = {}
): Promise<Reply> {
  const query = new URLSearchParams();
  if (options.name !== undefined) query.set('name', options.name);
  if (options.type !== undefined) query.set('type', options.type);
  const qs = query.size > 0 ? `?${query}` : '';
  return call(port, 'PUT', `/files${qs}`, {
    user: options.user,
    org: options.org,
    role: options.role,
    bytes,
  });
}

/** Fetches a download link and returns the status, headers and bytes. */
export async function download(link: string) {
  const response = await fetch(link);
  return {
    status: response.status,
    headers: response.headers,
    bytes: Buffer.from(await response.arrayBuffer()),
  };
}

// Small real files.
export const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from('IHDR-and-the-rest-of-a-tiny-image'),
]);
export const PDF = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
export const ZIP = Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(40, 1)]);
