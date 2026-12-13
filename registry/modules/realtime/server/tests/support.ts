// Test-only modules and helpers: an identity stand-in that reads a cookie (and, unlike a real
// provider, can be made to lack `authenticate`), a tenancy stand-in, a module that publishes
// through a route, and a module that defines its own room prefix.
import { request as httpRequest } from 'node:http';
import {
  createStack,
  defineModule,
  unauthenticated,
  type IdentityCapability,
  type IdentityUser,
  type KitLogger,
  type ModuleDefinition,
  type Stack,
  type StackProcess,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import realtime, { createRealtime } from '../index.js';

const base = {
  version: '1.0.0',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api', 'worker', 'realtime'] },
};

// ---- identity -----------------------------------------------------------------------------

/** Users the identity stand-in knows, by id. */
export const directory = new Map<string, IdentityUser>();

/** Registers a user and returns the cookie header that signs them in. */
export function signIn(id: string, name: string | null = null): string {
  directory.set(id, { id, email: `${id}@example.test`, name });
  return `session=${id}`;
}

function userFromCookie(cookie: unknown): IdentityUser | null {
  if (typeof cookie !== 'string') return null;
  const match = /(?:^|;\s*)session=([^;]+)/.exec(cookie);
  return (match && directory.get(match[1]!)) || null;
}

/** Set to make the identity stand-in fail when asked who a handshake belongs to. */
export const identityFailure = { on: false };

/**
 * Lets the first `after` handshake lookups succeed, then answers `deny` (nobody signed in) or
 * `throw`. A connection is looked up once at the upgrade and once when the socket opens, so
 * `after: 1` passes the upgrade and fails the check inside the socket handler.
 */
export const identityGate: { after: number; mode: 'deny' | 'throw' | null; calls: number } = {
  after: 0,
  mode: null,
  calls: 0,
};

/** An identity provider; `withAuthenticate: false` is one that cannot identify a handshake. */
export function identityModule(withAuthenticate = true): ModuleDefinition {
  return defineModule({
    manifest: {
      ...base,
      name: 'testauth',
      kind: 'feature',
      description: 'Identity stand-in for tests.',
      provides: ['identity'],
    },
    setup(ctx) {
      const identity: IdentityCapability = {
        get(req) {
          const user = userFromCookie(req.headers.cookie);
          return { isAuthenticated: user !== null, user };
        },
        require(req) {
          const user = userFromCookie(req.headers.cookie);
          if (!user) throw unauthenticated();
          return { isAuthenticated: true, user };
        },
        getUser: async id => directory.get(id) ?? null,
        getUsers: async ids => ids.flatMap(id => directory.get(id) ?? []),
        ...(withAuthenticate
          ? {
              async authenticate(headers) {
                if (identityFailure.on) throw new Error('identity store down');
                if (identityGate.mode && ++identityGate.calls > identityGate.after) {
                  if (identityGate.mode === 'throw') throw new Error('identity store down');
                  return { isAuthenticated: false, user: null };
                }
                const user = userFromCookie(headers.cookie);
                return { isAuthenticated: user !== null, user };
              },
            }
          : {}),
      };
      ctx.provide('identity', identity);
    },
  });
}

// ---- tenant -------------------------------------------------------------------------------

/** org id -> user id -> role, for the tenancy stand-in. */
export const memberships = new Map<string, Map<string, string>>();

export function addMember(orgId: string, userId: string, role = 'member'): void {
  let org = memberships.get(orgId);
  if (!org) memberships.set(orgId, (org = new Map()));
  org.set(userId, role);
}

export function tenantModule(withRoleIn = true): ModuleDefinition {
  return defineModule({
    manifest: {
      ...base,
      name: 'testtenant',
      kind: 'feature',
      description: 'Tenancy stand-in for tests.',
      provides: ['tenant'],
    },
    setup(ctx) {
      ctx.provide('tenant', {
        get: () => null,
        require() {
          throw new Error('not used');
        },
        ...(withRoleIn
          ? {
              roleIn: async (userId: string, orgId: string) =>
                memberships.get(orgId)?.get(userId) ?? null,
            }
          : {}),
      });
    },
  });
}

// ---- publisher and a module with its own rooms --------------------------------------------------

/** Rooms `chat:<name>` the `chat` module lets a user into: `chat:open`, and `chat:vip` for vips. */
export const vips = new Set<string>();

/** A module that publishes on request and defines the `chat` room prefix. */
export const chatModule = defineModule({
  manifest: {
    ...base,
    name: 'chat',
    kind: 'feature',
    description: 'Defines a room prefix and publishes for tests.',
    requires: ['realtime'],
  },
  setup(ctx) {
    const rt = ctx.use('realtime');
    rt.defineRoom(
      'chat',
      (who, room) => room === 'chat:open' || (room === 'chat:vip' && vips.has(who.user.id))
    );
    ctx.route({
      method: 'POST',
      path: '/publish',
      auth: 'public',
      handler: async req => {
        const { room, event, data } = req.body as { room: string; event: string; data: unknown };
        await rt.publish(room, event, data);
        return { published: true };
      },
    });
  },
});

// ---- stacks -------------------------------------------------------------------------------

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

export interface BootOptions {
  process: StackProcess;
  /** Listens when set; a worker or a publish-only stack may leave it out. */
  port?: number;
  modules?: ModuleDefinition[];
  /** Extra modules, after the identity stand-in and realtime. */
  extra?: ModuleDefinition[];
  env?: Record<string, string>;
  logger?: KitLogger;
  /** How often memberships and sessions are re-checked; the default module's own setting otherwise. */
  recheckMs?: number;
}

const running: Stack[] = [];
const clients: Client[] = [];
let ports = 36900;

/** A port from the range these tests own; one per listening stack. */
export function nextPort(): number {
  if (ports > 36949) throw new Error('Out of test ports (36900-36949)');
  return ports++;
}

/** Closes every client and stack started since the last call. */
export async function closeAll(): Promise<void> {
  for (const c of clients.splice(0)) c.close();
  for (const s of running.splice(0)) await s.close();
}

export async function boot(options: BootOptions): Promise<Stack> {
  const modules = options.modules ?? [
    identityModule(),
    options.recheckMs === undefined ? realtime : createRealtime({ recheckMs: options.recheckMs }),
    chatModule,
    ...(options.extra ?? []),
  ];
  const stack = await createStack({
    process: options.process,
    modules,
    db,
    roles: {},
    logger: options.logger,
    env: { DATABASE_URL: process.env.DATABASE_URL, ...options.env },
  });
  running.push(stack);
  if (options.port !== undefined) await stack.listen(options.port);
  return stack;
}

// ---- http and sockets ---------------------------------------------------------------------

export const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

export async function until(check: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Timed out waiting for condition');
    await sleep(10);
  }
}

export async function publishVia(port: number, room: string, event: string, data: unknown) {
  const res = await fetch(`http://127.0.0.1:${port}/api/chat/publish`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ room, event, data }),
  });
  if (res.status !== 200) throw new Error(`publish failed: ${res.status} ${await res.text()}`);
}

export interface Frame {
  event: string;
  data: any;
}

export interface Client {
  frames: Frame[];
  /** Resolves with the close code. */
  closed: Promise<number>;
  isOpen(): boolean;
  send(event: string, data?: unknown): void;
  /** Waits for a frame matching the predicate, which may already have arrived. */
  waitFor(match: (frame: Frame) => boolean, ms?: number): Promise<Frame>;
  /** Frames of one event, in order. */
  of(event: string): Frame[];
  close(): void;
}

/** Connects with Node's WebSocket, signed in as `cookie` when given. */
export function connect(port: number, cookie?: string): Promise<Client> {
  const Socket = (globalThis as any).WebSocket;
  const ws = new Socket(`ws://127.0.0.1:${port}/api/realtime`, {
    headers: cookie ? { cookie } : {},
  });
  const frames: Frame[] = [];
  let open = false;
  const client: Client = {
    frames,
    closed: new Promise<number>(resolve => {
      ws.addEventListener('close', (e: { code: number }) => {
        open = false;
        resolve(e.code);
      });
    }),
    isOpen: () => open,
    send: (event, data) => ws.send(JSON.stringify({ event, data })),
    async waitFor(match, ms = 5000) {
      let found: Frame | undefined;
      await until(() => (found = frames.find(match)) !== undefined, ms);
      return found!;
    },
    of: event => frames.filter(f => f.event === event),
    close: () => ws.close(),
  };
  ws.addEventListener('message', (e: { data: string }) => {
    frames.push(JSON.parse(e.data));
  });
  clients.push(client);
  return new Promise((resolve, reject) => {
    ws.addEventListener('open', () => {
      open = true;
      resolve(client);
    });
    ws.addEventListener('error', () => reject(new Error('WebSocket failed to open')));
  });
}

/** What an upgrade request got: refused with a status, or accepted (and closed again). */
export function upgrade(port: number, cookie?: string): Promise<{ status: number | 'upgraded' }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port,
      path: '/api/realtime',
      headers: {
        connection: 'Upgrade',
        upgrade: 'websocket',
        'sec-websocket-version': '13',
        'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        ...(cookie ? { cookie } : {}),
      },
    });
    req.on('response', res => {
      res.resume();
      resolve({ status: res.statusCode ?? 0 });
    });
    req.on('upgrade', (_res, socket) => {
      socket.destroy();
      resolve({ status: 'upgraded' });
    });
    req.on('error', reject);
    req.end();
  });
}
