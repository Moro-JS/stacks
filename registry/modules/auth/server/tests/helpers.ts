import { defineModule, type CapabilityName, type ModuleContext } from '@morojs/stacks/kit';
import * as stackDb from '@stack/db';
import { jobs } from '@stack/db/schema/queue-db';
import {
  accountLocks,
  accounts,
  rateLimits,
  sessions,
  users,
  verifications,
} from '@stack/db/schema/auth';

export const dbNamespace = stackDb;

export const url = process.env.DATABASE_URL as string;
if (!url) throw new Error('DATABASE_URL is required');

export const secret = 'test-secret-test-secret-test-secret-0123456789';

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error('Timed out waiting for condition');
}

/** Env for one stack; `port` also fixes the public origin the links are built from. */
export function stackEnv(port: number, extra: Record<string, string> = {}) {
  return {
    DATABASE_URL: url,
    AUTH_SECRET: secret,
    APP_URL: `http://127.0.0.1:${port}`,
    QUEUE_DB_POLL_MS: '40',
    QUEUE_DB_IDLE_POLL_MS: '40',
    ...extra,
  };
}

export async function cleanTables(db: stackDb.Db) {
  await db.delete(jobs);
  await db.delete(sessions);
  await db.delete(accounts);
  await db.delete(verifications);
  await db.delete(rateLimits);
  await db.delete(accountLocks);
  await db.delete(users);
}

/** A module that exists only for a test. */
export function testModule(options: {
  name: string;
  kind?: 'feature' | 'provider';
  provides?: CapabilityName[];
  requires?: CapabilityName[];
  optional?: CapabilityName[];
  /** Permissions only a platform role can hold. */
  platformPermissions?: string[];
  runs: Array<'api' | 'worker'>;
  setup: (ctx: ModuleContext) => void | Promise<void>;
}) {
  const provider = options.kind === 'provider';
  return defineModule({
    manifest: {
      name: options.name,
      version: '1.0.0',
      kind: provider ? 'provider' : 'feature',
      ...(provider && { slot: options.provides?.[0] }),
      description: 'Test-only module',
      stacks: '^1.0.0',
      provides: options.provides ?? [],
      requires: options.requires ?? [],
      optional: options.optional ?? [],
      ...(options.platformPermissions && { platformPermissions: options.platformPermissions }),
      server: { entry: './index.ts', runs: options.runs },
      publisher: 'test',
      license: 'MIT',
    },
    setup: options.setup,
  });
}

export function cookieFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map(c => c.split(';')[0])
    .join('; ');
}

let counter = 0;
export function uniqueEmail(prefix = 'user') {
  counter += 1;
  return `${prefix}-${Date.now()}-${counter}@example.com`;
}

export async function signUp(origin: string, email = uniqueEmail(), name = 'Test User') {
  const res = await fetch(`${origin}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: 'correct horse battery staple', name }),
  });
  const body = (await res.json()) as { user?: { id: string; email: string; name: string } };
  return {
    status: res.status,
    cookie: cookieFrom(res),
    token: res.headers.get('set-auth-token'),
    user: body.user,
  };
}
