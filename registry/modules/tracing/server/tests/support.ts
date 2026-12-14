// Helpers for the tracing tests. The project installs `@opentelemetry/api`; the repository has it
// as a devDependency, so the tests link it into the working directory the way a project's
// apps/api has it, and register a minimal tracer provider, propagator and context manager of their own: the SDK
// is not needed to see what the module produces.
import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync } from 'node:fs';
import { mkdir, symlink, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  createStack,
  defineModule,
  type IdentityCapability,
  type KitLogger,
  type ModuleDefinition,
  type Stack,
} from '@morojs/stacks/kit';
import * as db from '@stack/db';
import tracing from '../index.js';

export const silent: KitLogger = { debug() {}, info() {}, warn() {}, error() {} };

export interface RecordedSpan {
  name: string;
  kind: number;
  traceId: string;
  spanId: string;
  parentSpanId: string | undefined;
  attributes: Record<string, unknown>;
  events: { name: string; attributes?: Record<string, unknown> }[];
  status: { code: number; message?: string };
  ended: boolean;
}

export const spans: RecordedSpan[] = [];

let api: any;

/** Where `@opentelemetry/api` is installed (the repository's devDependency), or null. */
function findApiDir(): string | null {
  let file: string;
  try {
    // The package's `exports` do not expose package.json, so start from its entry point.
    file = createRequire(join(process.cwd(), 'x.js')).resolve('@opentelemetry/api');
  } catch {
    return null;
  }
  for (let dir = dirname(file); dir !== dirname(dir); dir = dirname(dir)) {
    if (existsSync(join(dir, 'package.json')) && basename(dir) === 'api') return dir;
  }
  return null;
}

/** Links the API package into ./node_modules of the working directory (where a project has it). */
export async function installApi(): Promise<string> {
  const found = findApiDir();
  if (!found) {
    throw new Error(
      'These tests need @opentelemetry/api: it is a devDependency of the repository (npm install)'
    );
  }
  const target = join(process.cwd(), 'node_modules/@opentelemetry/api');
  if (!existsSync(target)) {
    await mkdir(dirname(target), { recursive: true });
    await symlink(found, target, 'dir');
  }
  return target;
}

export async function removeApiLink(): Promise<void> {
  await rm(join(process.cwd(), 'node_modules/@opentelemetry'), { recursive: true, force: true });
}

const hex = (bytes: number): string =>
  Array.from({ length: bytes }, () =>
    Math.floor(Math.random() * 256)
      .toString(16)
      .padStart(2, '0')
  ).join('');

/** Registers the test provider, propagator and context manager on the global API. */
export async function registerTelemetry(): Promise<any> {
  await installApi();
  const file = createRequire(join(process.cwd(), 'x.js')).resolve('@opentelemetry/api');
  const loaded: any = await import(pathToFileURL(file).href);
  api = loaded.trace ? loaded : loaded.default;

  class ContextManager {
    _asyncLocalStorage = new AsyncLocalStorage<any>();
    active() {
      return this._asyncLocalStorage.getStore() ?? api.ROOT_CONTEXT;
    }
    with(context: any, fn: any, thisArg?: unknown, ...args: unknown[]) {
      return this._asyncLocalStorage.run(context, fn.bind(thisArg), ...args);
    }
    bind(context: any, target: any) {
      return typeof target === 'function'
        ? (...args: unknown[]) => this.with(context, target, undefined, ...args)
        : target;
    }
    enable() {
      return this;
    }
    disable() {
      this._asyncLocalStorage.disable();
      return this;
    }
  }

  class Span {
    constructor(readonly record: RecordedSpan) {}
    spanContext() {
      return { traceId: this.record.traceId, spanId: this.record.spanId, traceFlags: 1 };
    }
    setAttribute(key: string, value: unknown) {
      this.record.attributes[key] = value;
      return this;
    }
    setAttributes(attributes: Record<string, unknown>) {
      Object.assign(this.record.attributes, attributes);
      return this;
    }
    addEvent(name: string, attributes?: Record<string, unknown>) {
      this.record.events.push({ name, attributes });
      return this;
    }
    addLink() {
      return this;
    }
    addLinks() {
      return this;
    }
    setStatus(status: { code: number; message?: string }) {
      this.record.status = status;
      return this;
    }
    updateName(name: string) {
      this.record.name = name;
      return this;
    }
    end() {
      this.record.ended = true;
    }
    isRecording() {
      return !this.record.ended;
    }
    recordException(exception: { name?: string; message?: string; stack?: string }) {
      this.addEvent('exception', {
        'exception.type': exception.name,
        'exception.message': exception.message,
        'exception.stacktrace': exception.stack,
      });
    }
  }

  const provider = {
    getTracer: () => ({
      startSpan(name: string, options: any = {}, context: any = api.ROOT_CONTEXT) {
        const parent = api.trace.getSpanContext(context);
        const record: RecordedSpan = {
          name,
          kind: options.kind ?? 0,
          traceId: parent?.traceId ?? hex(16),
          spanId: hex(8),
          parentSpanId: parent?.spanId,
          attributes: { ...options.attributes },
          events: [],
          status: { code: 0 },
          ended: false,
        };
        spans.push(record);
        return new Span(record);
      },
      startActiveSpan() {
        throw new Error('not used');
      },
    }),
  };

  const propagator = {
    extract(context: any, carrier: any, getter: any) {
      const raw = getter.get(carrier, 'traceparent');
      const header = Array.isArray(raw) ? raw[0] : raw;
      const m = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(String(header ?? ''));
      if (!m) return context;
      return api.trace.setSpanContext(context, {
        traceId: m[1],
        spanId: m[2],
        traceFlags: parseInt(m[3]!, 16),
        isRemote: true,
      });
    },
    inject() {},
    fields: () => ['traceparent'],
  };

  api.context.setGlobalContextManager(new ContextManager());
  api.trace.setGlobalTracerProvider(provider);
  api.propagation.setGlobalPropagator(propagator);
  return api;
}

export function unregisterTelemetry(): void {
  api?.trace.disable();
  api?.context.disable();
  api?.propagation.disable();
}

// ---- stack ----------------------------------------------------------------------------------

const base = {
  version: '1.0.0',
  stacks: '^1.1.0',
  publisher: 'test',
  license: 'MIT',
  server: { runs: ['api', 'worker', 'realtime'] },
};

/** The trace id the active span had inside the handler of GET /api/probe/active. */
export const probe = defineModule({
  manifest: {
    ...base,
    name: 'probe',
    kind: 'feature',
    description: 'Routes the tracing tests call.',
  },
  setup(ctx) {
    ctx.route({
      method: 'GET',
      path: '/orgs/:id',
      auth: 'public',
      handler: async req => ({ id: req.params?.id }),
    });
    ctx.route({
      method: 'GET',
      path: '/active',
      auth: 'public',
      handler: async () => {
        await new Promise(resolve => setTimeout(resolve, 5));
        return { traceId: api.trace.getActiveSpan()?.spanContext().traceId ?? null };
      },
    });
    ctx.route({
      method: 'POST',
      path: '/boom',
      auth: 'public',
      handler: async () => {
        throw new Error('internal detail');
      },
    });
  },
});

/** Identity stand-in: the user is whoever the `x-user` header names. */
export const identityModule: ModuleDefinition = defineModule({
  manifest: {
    ...base,
    name: 'testauth',
    kind: 'feature',
    description: 'Identity stand-in.',
    provides: ['identity'],
  },
  setup(ctx) {
    const get: IdentityCapability['get'] = req => {
      const id = req.headers?.['x-user'];
      return typeof id === 'string'
        ? { isAuthenticated: true, user: { id, email: `${id}@example.test`, name: null } }
        : { isAuthenticated: false, user: null };
    };
    ctx.provide('identity', {
      get,
      require: req => {
        const found = get(req);
        if (!found.user) throw new Error('unauthenticated');
        return { isAuthenticated: true, user: found.user };
      },
      getUser: async () => null,
      getUsers: async () => [],
    });
  },
});

/** Tenancy stand-in: the organization is named by the `x-org` header. */
export const tenantModule: ModuleDefinition = defineModule({
  manifest: {
    ...base,
    name: 'testtenant',
    kind: 'feature',
    description: 'Tenancy stand-in.',
    provides: ['tenant'],
  },
  setup(ctx) {
    ctx.provide('tenant', {
      get: req => {
        const orgId = req.headers?.['x-org'];
        return typeof orgId === 'string' ? { orgId, role: 'member' } : null;
      },
      require() {
        throw new Error('not used');
      },
    });
  },
});

export const running: Stack[] = [];

export async function boot(options: {
  port: number;
  config?: Record<string, unknown>;
  module?: ModuleDefinition;
  extra?: ModuleDefinition[];
}): Promise<Stack> {
  const stack = await createStack({
    process: 'api',
    modules: [options.module ?? tracing, probe, ...(options.extra ?? [])],
    db,
    roles: {},
    logger: silent,
    config: { modules: { tracing: options.config ?? {} } },
    env: { DATABASE_URL: process.env.DATABASE_URL },
  });
  running.push(stack);
  await stack.listen(options.port);
  return stack;
}

export async function closeAll(): Promise<void> {
  for (const s of running.splice(0)) await s.close();
}

export const url = (port: number, path: string): string => `http://127.0.0.1:${port}${path}`;

/** Waits for the span of a finished request to end (the span ends when the response does). */
export async function settle(): Promise<void> {
  const end = Date.now() + 2000;
  while (spans.some(s => !s.ended) && Date.now() < end) await new Promise(r => setTimeout(r, 5));
  await new Promise(r => setTimeout(r, 10));
}
