import { describe, test, expect, afterEach } from '@jest/globals';
import {
  createMemoryQueue,
  KIT_ENV_KEYS,
  createStack,
  defineModule,
  StackBootError,
  type CreateStackOptions,
  type ModuleContext,
  type QueueCapability,
  type Stack,
} from '../../src/kit/index.js';

// Ports 26200-26229 belong to this file. Every port a unit test listens on is below 32768: Linux
// gives out the ports above that for outgoing connections, so a fixed one up there is sometimes
// already taken on a CI runner.
let nextPort = 26200;
const port = () => nextPort++;

const manifest = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  version: '1.0.0',
  kind: 'feature',
  description: 'test module',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
  ...extra,
});

const mod = (
  name: string,
  extra: Record<string, unknown> = {},
  setup: (ctx: ModuleContext) => void | Promise<void> = () => {}
) => defineModule({ manifest: manifest(name, extra), setup });

const provider = (
  name: string,
  slot: string,
  impl: unknown,
  extra: Record<string, unknown> = {},
  trace?: string[]
) =>
  mod(name, { kind: 'provider', slot, provides: [slot], ...extra }, ctx => {
    trace?.push(`setup:${name}`);
    ctx.provide(slot as 'mailer', impl as never);
  });

// A queue provider, so the api process does not fall back to running worker code itself.
const queueStub = () => provider('queue-stub', 'queue', createMemoryQueue());

function fakeDb(trace: string[] = []) {
  const state = { pingFails: false };
  const ns = {
    createDb: (url: string) => ({
      db: { url },
      close: async () => void trace.push('db.close'),
    }),
    dialect: 'sqlite' as const,
    ping: async () => {
      if (state.pingFails) throw new Error('db down');
    },
  };
  return { ns, state };
}

const quietLogger = () => {
  const lines: Array<[string, string]> = [];
  const log = (level: string) => (message: string) => void lines.push([level, message]);
  return {
    lines,
    logger: { debug: log('debug'), info: log('info'), warn: log('warn'), error: log('error') },
  };
};

const stacks: Stack[] = [];
afterEach(async () => {
  await Promise.all(stacks.splice(0).map(s => s.close()));
});

async function boot(
  options: Partial<CreateStackOptions> & Pick<CreateStackOptions, 'modules'>,
  env: Record<string, string> = {}
) {
  const { ns } = fakeDb();
  const stack = await createStack({
    process: 'api',
    db: ns,
    env: { DATABASE_URL: 'fake://db', ...env },
    ...options,
  });
  stacks.push(stack);
  return stack;
}

const bootError = async (options: Parameters<typeof boot>[0], env?: Record<string, string>) => {
  try {
    await boot(options, env);
  } catch (err) {
    return err as Error;
  }
  throw new Error('expected createStack to throw');
};

const get = async (p: number, path: string) => {
  const res = await fetch(`http://localhost:${p}${path}`);
  return { status: res.status, body: (await res.json()) as any };
};

describe('capability resolution', () => {
  test('reports every missing capability, naming the module that needs it', async () => {
    const err = await bootError({
      modules: [
        mod('alpha', { requires: ['mailer', 'cache'] }),
        mod('beta', { requires: ['storage'] }),
      ],
    });
    expect(err).toBeInstanceOf(StackBootError);
    expect(err.message).toContain('module "alpha" requires "mailer"');
    expect(err.message).toContain('module "alpha" requires "cache"');
    expect(err.message).toContain('module "beta" requires "storage"');
    expect((err as StackBootError).problems).toHaveLength(3);
  });

  test('db, queue and events are always satisfied', async () => {
    const stack = await boot({ modules: [mod('alpha', { requires: ['db', 'queue', 'events'] })] });
    expect(stack.capabilities.db?.dialect).toBe('sqlite');
    expect(stack.capabilities.events).toBeDefined();
    expect(stack.capabilities.queue).toBeDefined();
  });

  test('two providers of one capability is an error naming both', async () => {
    const err = await bootError({
      modules: [provider('mail-a', 'mailer', {}), provider('mail-b', 'mailer', {})],
    });
    expect(err.message).toContain('"mailer" is provided by both "mail-a" and "mail-b"');
  });

  test('a cycle is an error naming the modules in it', async () => {
    const err = await bootError({
      modules: [
        provider('mail-x', 'mailer', {}, { requires: ['cache'] }),
        provider('cache-x', 'cache', {}, { requires: ['mailer'] }),
        mod('bystander', { requires: ['cache'] }),
      ],
    });
    expect(err.message).toContain('Module dependency cycle');
    expect(err.message).toMatch(/cache-x -> mail-x -> cache-x|mail-x -> cache-x -> mail-x/);
    expect(err.message).not.toContain('bystander');
  });

  test('providers are set up before the modules that require them, whatever the list order', async () => {
    const trace: string[] = [];
    const user = mod('user-a', { requires: ['mailer'] }, ctx => {
      trace.push('setup:user-a');
      expect(ctx.use('mailer')).toBe(impl);
    });
    const impl = { send: async () => {} };
    await boot({ modules: [user, provider('mail-z', 'mailer', impl, {}, trace)] });
    expect(trace).toEqual(['setup:mail-z', 'setup:user-a']);
  });

  test('optional capabilities order too when the provider is installed', async () => {
    const trace: string[] = [];
    const impl = { send: async () => {} };
    const user = mod('user-a', { optional: ['mailer'] }, ctx => {
      trace.push(`user-a sees ${ctx.maybe('mailer') ? 'mailer' : 'nothing'}`);
    });
    await boot({ modules: [user, provider('mail-z', 'mailer', impl, {}, trace)] });
    expect(trace).toEqual(['setup:mail-z', 'user-a sees mailer']);
  });

  test('an optional capability that is not installed is simply absent', async () => {
    let seen: unknown = 'unset';
    await boot({
      modules: [mod('user-a', { optional: ['mailer'] }, ctx => void (seen = ctx.maybe('mailer')))],
    });
    expect(seen).toBeUndefined();
  });

  test('a provider that never provides is reported', async () => {
    const lazy = mod('mail-lazy', { kind: 'provider', slot: 'mailer', provides: ['mailer'] });
    const err = await bootError({ modules: [lazy] });
    expect(err.message).toContain('"mail-lazy" lists "mailer" in provides but never called');
  });

  test('invalid manifests are reported together, before anything starts', async () => {
    const err = await bootError({
      modules: [mod('Bad_One'), mod('ok-one', { kind: 'provider' })],
    });
    expect(err.message).toContain('Bad_One');
    expect(err.message).toContain('providers must declare a slot');
  });

  test('duplicate module names and values not made by defineModule are reported', async () => {
    const err = await bootError({
      modules: [mod('same'), mod('same'), { manifest: manifest('raw'), setup() {} } as never],
    });
    expect(err.message).toContain('module "same" is listed twice');
    expect(err.message).toContain('not created with defineModule');
  });
});

describe('per-process filtering', () => {
  test('modules whose server.runs excludes the process are not set up', async () => {
    const trace: string[] = [];
    const modules = [
      mod('api-only', { server: { runs: ['api'] } }, () => void trace.push('api-only')),
      mod('worker-only', { server: { runs: ['worker'] } }, () => void trace.push('worker-only')),
      mod('both', {}, () => void trace.push('both')),
    ];
    await boot({ modules: [queueStub(), ...modules], process: 'api' });
    expect(trace.sort()).toEqual(['api-only', 'both']);
    trace.length = 0;
    await boot({ modules: [queueStub(), ...modules], process: 'worker' });
    expect(trace.sort()).toEqual(['both', 'worker-only']);
  });

  test('a requirement met only by a provider that does not run here says so', async () => {
    const err = await bootError({
      modules: [
        queueStub(),
        mod('needs-mail', { requires: ['mailer'] }),
        provider('mail-w', 'mailer', {}, { server: { runs: ['worker'] } }),
      ],
      process: 'api',
    });
    expect(err.message).toContain('"mail-w" provides it but does not run in the api process');
  });

  test('a provider in another process does not collide with one that runs here', async () => {
    await boot({
      modules: [
        queueStub(),
        provider('mail-a', 'mailer', {}, { server: { runs: ['api'] } }),
        provider('mail-w', 'mailer', {}, { server: { runs: ['worker'] } }),
      ],
    });
  });

  test('calls that do not apply to the process are ignored silently', async () => {
    const noop = () => undefined;
    const setup = (ctx: ModuleContext) => {
      ctx.middleware((_req, _res, next) => next());
      ctx.route({ method: 'GET', path: '/x', auth: 'public', handler: noop });
      ctx.on('other.thing', noop);
      ctx.job('calls.tick', { every: '1m' }, noop);
      ctx.worker('calls.work', noop);
    };
    const worker = await boot({
      modules: [queueStub(), mod('calls', {}, setup)],
      process: 'worker',
    });
    const p = port();
    await worker.listen(p);
    expect((await get(p, '/api/calls/x')).status).toBe(404);
    const api = await boot({ modules: [queueStub(), mod('calls', {}, setup)], process: 'api' });
    const q = port();
    await api.listen(q);
    expect((await get(q, '/api/calls/x')).status).toBe(200);
  });
});

describe('env', () => {
  test('required keys are reported together across modules; defaults apply', async () => {
    const err = await bootError(
      {
        modules: [
          mod('alpha', { env: { ALPHA_KEY: { required: true, description: 'the key' } } }),
          mod('beta', { env: { BETA_KEY: { required: true }, BETA_OPT: {} } }),
        ],
      },
      { DATABASE_URL: '' }
    );
    expect(err.message).toContain('env DATABASE_URL is not set');
    expect(err.message).toContain('module "alpha" needs env ALPHA_KEY (the key)');
    expect(err.message).toContain('module "beta" needs env BETA_KEY');
    expect(err.message).not.toContain('BETA_OPT');
  });

  test('ctx.env holds only the module declared keys, with defaults and overrides', async () => {
    let seen: Record<string, string> = {};
    await boot(
      {
        modules: [
          mod(
            'alpha',
            { env: { ALPHA_A: { default: 'dflt' }, ALPHA_B: { default: 'dflt' }, ALPHA_C: {} } },
            ctx => void (seen = { ...ctx.env })
          ),
        ],
      },
      { ALPHA_B: 'override', OTHER_SECRET: 'nope' }
    );
    expect(seen).toEqual({
      ALPHA_A: 'dflt',
      ALPHA_B: 'override',
      APP_URL: 'http://localhost:3100',
    });
  });

  test('APP_URL reaches every module without being declared, defaulted and normalized', async () => {
    const seen: string[] = [];
    const modules = [mod('alpha', {}, ctx => void seen.push(ctx.env.APP_URL))];
    await boot({ modules });
    await boot({ modules }, { APP_URL: 'https://app.example.com/' });
    expect(seen).toEqual(['http://localhost:3100', 'https://app.example.com']);
    expect(KIT_ENV_KEYS.APP_URL.default).toBe('http://localhost:3100');
  });

  test.each(['not a url', 'ftp://host', '/relative'])(
    'an invalid APP_URL %p stops boot',
    async v => {
      const err = await bootError({ modules: [mod('alpha')] }, { APP_URL: v });
      expect(err.message).toContain('env APP_URL must be an absolute http(s) URL');
    }
  );

  test('a manifest that declares a kit-level key is an error', async () => {
    const err = await bootError({
      modules: [mod('alpha', { env: { APP_URL: { default: 'x' } } })],
    });
    expect(err.message).toContain('APP_URL is provided by the kit to every module; remove it');
  });

  test('an empty value counts as missing', async () => {
    let seen: Record<string, string> = {};
    await boot(
      {
        modules: [
          mod(
            'alpha',
            { env: { ALPHA_A: { default: 'dflt' } } },
            ctx => void (seen = { ...ctx.env })
          ),
        ],
      },
      { ALPHA_A: '' }
    );
    expect(seen.ALPHA_A).toBe('dflt');
  });
});

describe('ctx.provide / use / maybe', () => {
  const setupError = async (extra: Record<string, unknown>, fn: (ctx: ModuleContext) => void) =>
    bootError({ modules: [mod('subject', extra, fn)] });

  test('provide rejects names missing from the manifest provides', async () => {
    const err = await setupError({}, ctx => ctx.provide('mailer', {} as never));
    expect(err.message).toContain('Module "subject" cannot provide "mailer"');
  });

  test('provide rejects db and events, which the kit creates', async () => {
    const err = await setupError({ provides: ['events'] }, ctx =>
      ctx.provide('events', {} as never)
    );
    expect(err.message).toContain('provides "events", which the kit builds itself');
    const err2 = await setupError({ kind: 'provider', slot: 'db', provides: ['db'] }, ctx =>
      ctx.provide('db', {} as never)
    );
    expect(err2.message).toContain('Module "subject" cannot provide "db"');
  });

  test('provide twice throws', async () => {
    const err = await setupError({ provides: ['cache'] }, ctx => {
      ctx.provide('cache', {} as never);
      ctx.provide('cache', {} as never);
    });
    expect(err.message).toContain('Module "subject" provided "cache" twice');
  });

  test('use rejects names not in requires, but db, queue and events are always allowed', async () => {
    const err = await setupError({}, ctx => ctx.use('mailer'));
    expect(err.message).toContain('Module "subject" cannot use "mailer"');
    await boot({
      modules: [
        mod('subject', {}, ctx => {
          ctx.use('db');
          ctx.use('queue');
          ctx.use('events');
        }),
      ],
    });
  });

  test('use of a required capability returns the provided implementation', async () => {
    const impl = { get: async () => null, set: async () => {}, delete: async () => {} };
    let got: unknown;
    await boot({
      modules: [
        provider('cache-x', 'cache', impl),
        mod('subject', { requires: ['cache'] }, ctx => void (got = ctx.use('cache'))),
      ],
    });
    expect(got).toBe(impl);
  });

  test('maybe rejects names not in optional', async () => {
    const err = await setupError({ requires: ['cache'] }, ctx => ctx.maybe('cache'));
    // requires satisfied only by a provider, so install one
    expect(err.message).toContain('requires "cache"');
    const err2 = await bootError({
      modules: [
        provider('cache-x', 'cache', {}),
        mod('subject', {}, ctx => void ctx.maybe('cache')),
      ],
    });
    expect(err2.message).toContain('Module "subject" cannot use "cache" with maybe()');
  });

  test('ctx exposes module, process, db, app and log', async () => {
    let seen: any;
    const stack = await boot({
      modules: [mod('subject', {}, ctx => void (seen = ctx))],
    });
    expect(seen.module).toBe('subject');
    expect(seen.process).toBe('api');
    expect(seen.db).toEqual({ url: 'fake://db' });
    expect(seen.app).toBe(stack.app);
    expect(typeof seen.log.info).toBe('function');
  });

  test('a throwing setup is reported with the module name and the stack is cleaned up', async () => {
    const trace: string[] = [];
    const { ns } = fakeDb(trace);
    const p = createStack({
      process: 'api',
      db: ns,
      env: { DATABASE_URL: 'x' },
      modules: [
        mod('exploder', {}, () => {
          throw new Error('kaboom');
        }),
      ],
    });
    await expect(p).rejects.toThrow('Module "exploder" failed during setup: kaboom');
    expect(trace).toEqual(['db.close']);
  });
});

describe('names are checked', () => {
  const fails = async (fn: (ctx: ModuleContext) => void, process: 'api' | 'worker' = 'worker') => {
    const err = await bootError({ modules: [mod('billing', {}, fn)], process });
    return err.message;
  };

  test('job and queue names must start with <module>.', async () => {
    expect(await fails(ctx => ctx.job('expire', { every: '1m' }, () => {}))).toContain(
      'Module "billing" job "expire" must start with "billing."'
    );
    expect(await fails(ctx => ctx.worker('other.work', () => {}))).toContain(
      'queue "other.work" must start with "billing."'
    );
  });

  test('the check applies in every process so mistakes surface early', async () => {
    expect(await fails(ctx => ctx.worker('other.work', () => {}), 'api')).toContain(
      'must start with'
    );
  });

  test('emitted events must start with <module>.; subscribing to anything is fine', async () => {
    let events: any;
    await boot({
      modules: [mod('billing', {}, ctx => void (events = ctx.use('events')))],
    });
    await expect(events.emit(null, 'tenancy.org.created', {})).rejects.toThrow(
      'Module "billing" emits event "tenancy.org.created" must start with "billing."'
    );
    await expect(events.emit(null, 'billing.invoice.paid', {})).resolves.toBeUndefined();
    await boot({
      modules: [mod('billing', {}, ctx => ctx.on('tenancy.org.created', () => {}))],
      process: 'worker',
    });
  });

  test('an invalid schedule throws at setup', async () => {
    expect(await fails(ctx => ctx.job('billing.x', { cron: 'nope' }, () => {}))).toContain('cron');
  });
});

describe('queue', () => {
  test('without a provider the kit uses a memory queue and says so once', async () => {
    const { lines, logger } = quietLogger();
    const stack = await boot({ modules: [mod('a'), mod('b')], logger });
    expect(stack.capabilities.queue).toBeDefined();
    const warnings = lines.filter(
      ([level, m]) => level === 'warn' && m.includes('in-memory queue')
    );
    expect(warnings).toHaveLength(1);
  });

  test('a provider module supplies the queue; there is no warning', async () => {
    const { lines, logger } = quietLogger();
    const fake: QueueCapability = {
      enqueue: async () => ({ id: 'x', enqueued: true }),
      process() {},
      async start() {},
      async stop() {},
    };
    let used: unknown;
    const stack = await boot({
      modules: [
        provider('queue-x', 'queue', fake),
        mod('user-a', {}, ctx => void (used = ctx.use('queue'))),
      ],
      logger,
    });
    expect(lines.filter(([, m]) => m.includes('in-memory'))).toHaveLength(0);
    expect(await (used as QueueCapability).enqueue('user-a.x', {})).toEqual({
      id: 'x',
      enqueued: true,
    });
    expect(stack.capabilities.queue).toBeDefined();
  });

  test('a module sees the queue only through its own names; stack. is reserved; start and stop throw', async () => {
    let q: QueueCapability | undefined;
    await boot({
      modules: [queueStub(), mod('notes', {}, ctx => void (q = ctx.use('queue')))],
    });
    await expect(q!.enqueue('stack.event', { name: 'billing.paid', payload: {} })).rejects.toThrow(
      'queue name "stack.event" is reserved for the kit'
    );
    await expect(q!.enqueue('billing.sync', {})).rejects.toThrow(
      'Module "notes" queue name "billing.sync" must start with "notes."'
    );
    expect(() => q!.process('billing.sync', () => {})).toThrow('must start with "notes."');
    expect(() => q!.process('stack.deliver', () => {})).toThrow('reserved');
    await expect(q!.start()).rejects.toThrow('the kit does that');
    await expect(q!.stop()).rejects.toThrow('the kit does that');
    await expect(q!.enqueue('notes.ok', {})).resolves.toMatchObject({ enqueued: true });
    expect(() => q!.process('notes.ok', () => {})).not.toThrow();
  });

  test('in production, no queue provider is a boot error', async () => {
    const err = await bootError({ modules: [mod('a')] }, { NODE_ENV: 'production' });
    expect(err.message).toContain('Install a queue provider');
    // a provider makes it boot
    await boot({ modules: [queueStub(), mod('a')] }, { NODE_ENV: 'production' });
  });

  test('outside production, a lone api process runs subscribers, jobs and workers itself', async () => {
    const { lines, logger } = quietLogger();
    const got: string[] = [];
    const emitting = mod('emits', {}, ctx => {
      ctx.worker('emits.work', job => void got.push(`work:${(job.payload as any).n}`));
      ctx.job('emits.tick', { every: '1m' }, () => void got.push('tick'));
    });
    const hearing = mod('hears', { server: { runs: ['worker'] } }, ctx =>
      ctx.on('emits.done', e => void got.push(`event:${e.name}`))
    );
    const stack = await boot({ modules: [emitting, hearing], logger });
    await stack.listen(port());
    const queue = stack.capabilities.queue!;
    await queue.enqueue('emits.work', { n: 1 });
    await stack.capabilities.events!.emit(null, 'emits.done', {});
    await new Promise(r => setTimeout(r, 50));
    expect(got.sort()).toContain('work:1');
    expect(got).toContain('event:emits.done');
    const warning = lines.find(([l, m]) => l === 'warn' && m.includes('in-memory queue'))!;
    expect(warning[1]).toContain('api process also runs subscribers, jobs and workers itself');
  });
});

describe('shutdown timing from the environment', () => {
  const shutdownOf = (stack: Stack) => (stack.app as any).shutdownSettings();

  test('defaults: no delay, 10 s drain', async () => {
    const stack = await boot({ modules: [] });
    expect(shutdownOf(stack)).toEqual({ delay: 0, timeout: 10000 });
  });

  test('SHUTDOWN_DELAY_MS and SHUTDOWN_DRAIN_MS override the defaults', async () => {
    const stack = await boot(
      { modules: [] },
      { SHUTDOWN_DELAY_MS: '1500', SHUTDOWN_DRAIN_MS: '4000' }
    );
    expect(shutdownOf(stack)).toEqual({ delay: 1500, timeout: 4000 });
  });

  test('options the host set win over the environment', async () => {
    const stack = await boot(
      { modules: [], moro: { server: { shutdown: { delay: 7, timeout: 9 } } } as never },
      { SHUTDOWN_DELAY_MS: '1500', SHUTDOWN_DRAIN_MS: '4000' }
    );
    expect(shutdownOf(stack)).toEqual({ delay: 7, timeout: 9 });
  });

  test('a worker applies only the drain', async () => {
    const stack = await boot(
      { modules: [], process: 'worker' },
      { SHUTDOWN_DELAY_MS: '1500', SHUTDOWN_DRAIN_MS: '4000' }
    );
    expect(shutdownOf(stack)).toEqual({ delay: 0, timeout: 4000 });
  });

  test.each([
    ['SHUTDOWN_DELAY_MS', '-1'],
    ['SHUTDOWN_DELAY_MS', '1.5'],
    ['SHUTDOWN_DRAIN_MS', 'soon'],
    ['SHUTDOWN_DRAIN_MS', ''],
  ])('%s=%p is a boot error naming the key', async (key, value) => {
    const err = await bootError({ modules: [] }, { [key]: value });
    expect(err.message).toContain(`${key} must be a non-negative integer`);
  });

  test('with a delay, a request after the stop signal is still served while readiness is 503', async () => {
    const stack = await boot({ modules: [] }, { SHUTDOWN_DELAY_MS: '1500' });
    const p = port();
    await stack.listen(p);
    expect((await get(p, '/health/ready')).status).toBe(200);
    // What the framework's SIGTERM handler runs: the delay with the listener open, then close().
    const closing = (stack.app as any).shutdownOnSignal('SIGTERM') as Promise<void>;
    await new Promise(r => setTimeout(r, 200));
    expect((await get(p, '/health/ready')).status).toBe(503);
    expect((await get(p, '/health')).status).toBe(200);
    await closing;
    await expect(fetch(`http://localhost:${p}/health`)).rejects.toThrow();
  });
});

describe('TRUST_PROXY', () => {
  const trustOf = async (value: string | undefined, host?: unknown) => {
    const stack = await boot(
      { modules: [], ...(host !== undefined ? { moro: { server: host } as never } : {}) },
      value === undefined ? {} : { TRUST_PROXY: value }
    );
    return (stack.app as any).config.server.trustProxy;
  };

  test.each([undefined, '', '  ', 'false', 'FALSE', '0'])('%p means not trusted', async value => {
    expect(await trustOf(value)).toBe(false);
  });

  test('a positive integer is a hop count, passed as a number', async () => {
    expect(await trustOf('1')).toBe(1);
    expect(await trustOf(' 2 ')).toBe(2);
  });

  test('a comma-separated list of addresses and ranges is passed as an array', async () => {
    expect(await trustOf('10.0.0.0/8, 192.168.1.5,fd00::/8,loopback')).toEqual([
      '10.0.0.0/8',
      '192.168.1.5',
      'fd00::/8',
      'loopback',
    ]);
  });

  test('what the host set itself wins', async () => {
    expect(await trustOf('1', { trustProxy: 3 })).toBe(3);
    expect(await trustOf('true', { trustProxy: false })).toBe(false);
  });

  test.each(['true', 'TRUE', 'True'])('%s is refused with what to set instead', async value => {
    const err = await bootError({ modules: [] }, { TRUST_PROXY: value });
    expect(err.message).toContain('TRUST_PROXY=true is refused');
    expect(err.message).toContain('1 behind one ingress, 2 behind a CDN and an ingress');
  });

  test.each([
    'yes',
    '1.5',
    '-1',
    '10.0.0.0/33',
    '10.0.0.0/x',
    '10.0.0.1,',
    '10.0.0.1,,::1',
    'host.example',
  ])('%p is a boot error naming the key', async value => {
    const err = await bootError({ modules: [] }, { TRUST_PROXY: value });
    expect(err.message).toContain('TRUST_PROXY must be false, a number of proxy hops');
  });

  describe('through a real request', () => {
    const whoAmI = mod('who', {}, ctx =>
      ctx.route({
        method: 'GET',
        path: '/ip',
        auth: 'public',
        handler: (req: any) => ({ ip: req.ip, ips: req.ips }),
      })
    );
    const ipFor = async (env: Record<string, string>) => {
      const stack = await boot({ modules: [whoAmI] }, env);
      const p = port();
      await stack.listen(p);
      const res = await fetch(`http://localhost:${p}/api/who/ip`, {
        headers: { 'x-forwarded-for': '203.0.113.9, 198.51.100.7' },
      });
      return (await res.json()).data as { ip: string; ips: string[] };
    };

    test('with one trusted hop the client is the entry that hop added, not the forged one', async () => {
      expect((await ipFor({ TRUST_PROXY: '1' })).ip).toBe('198.51.100.7');
    });

    test('unset, forwarded headers are ignored entirely', async () => {
      const seen = await ipFor({});
      expect(seen.ip).not.toContain('203.0.113.9');
      expect(seen.ip).not.toContain('198.51.100.7');
      expect(JSON.stringify(seen.ips)).not.toContain('203.0.113.9');
    });
  });
});

describe('health, listen and close', () => {
  test('GET /health and /health/ready; ready is 503 while ping rejects', async () => {
    const { ns, state } = fakeDb();
    const stack = await createStack({
      process: 'api',
      db: ns,
      env: { DATABASE_URL: 'x' },
      modules: [],
    });
    stacks.push(stack);
    const p = port();
    await stack.listen(p);
    expect((await get(p, '/health')).status).toBe(200);
    expect((await get(p, '/health/ready')).status).toBe(200);
    state.pingFails = true;
    const down = await get(p, '/health/ready');
    expect(down.status).toBe(503);
    expect(JSON.stringify(down.body)).not.toContain('db down');
    expect((await get(p, '/health')).status).toBe(200);
    state.pingFails = false;
    expect((await get(p, '/health/ready')).status).toBe(200);
  });

  test('serves GET /api/stack/session next to the health routes', async () => {
    const stack = await boot({ modules: [] });
    const p = port();
    await stack.listen(p);
    expect(await get(p, '/api/stack/session')).toEqual({
      status: 200,
      body: { success: true, data: { user: null, org: null, permissions: [] } },
    });
  });

  test('ready works without a ping function', async () => {
    const { ns } = fakeDb();
    const stack = await createStack({
      process: 'api',
      db: { createDb: ns.createDb, dialect: 'sqlite' },
      env: { DATABASE_URL: 'x' },
      modules: [],
    });
    stacks.push(stack);
    const p = port();
    await stack.listen(p);
    expect((await get(p, '/health/ready')).status).toBe(200);
  });

  test('both health routes are also served under /api', async () => {
    const stack = await boot({ modules: [] });
    const p = port();
    await stack.listen(p);
    for (const path of ['/health', '/health/ready', '/api/health', '/api/health/ready']) {
      expect(await get(p, path)).toEqual({ status: 200, body: { status: 'ok' } });
    }
  });

  test('readiness is 503 while shutdown drains in-flight requests', async () => {
    let p = 0;
    let during: unknown = 'unset';
    const stackRef: { stack?: Stack } = {};
    const stack = await boot({
      modules: [
        mod('alpha', {}, ctx =>
          ctx.route({
            method: 'GET',
            path: '/slow',
            auth: 'public',
            handler: async () => {
              void stackRef.stack!.close();
              await new Promise(r => setTimeout(r, 30));
              during = await fetch(`http://localhost:${p}/health/ready`)
                .then(r => r.status)
                .catch(() => 'refused');
              return 'done';
            },
          })
        ),
      ],
    });
    stackRef.stack = stack;
    p = port();
    await stack.listen(p);
    await get(p, '/api/alpha/slow').catch(() => undefined);
    await stack.close();
    // Either the probe reached the draining server (503) or the listener was already closed.
    expect([503, 'refused']).toContain(during);
  });

  test('listen uses PORT for api and HEALTH_PORT for worker; the worker serves only health', async () => {
    const apiPort = port();
    const workerPort = port();
    const apiStack = await boot(
      {
        modules: [
          mod('alpha', {}, ctx =>
            ctx.route({ method: 'GET', path: '/ping', auth: 'public', handler: () => 'pong' })
          ),
        ],
      },
      { PORT: String(apiPort), HEALTH_PORT: '1' }
    );
    await apiStack.listen();
    const workerStack = await boot(
      {
        process: 'worker',
        modules: [
          mod('alpha', {}, ctx =>
            ctx.route({ method: 'GET', path: '/ping', auth: 'public', handler: () => 'pong' })
          ),
        ],
      },
      { PORT: '1', HEALTH_PORT: String(workerPort) }
    );
    await workerStack.listen();
    expect((await get(apiPort, '/api/alpha/ping')).body).toEqual({ success: true, data: 'pong' });
    expect((await get(workerPort, '/health')).status).toBe(200);
    expect((await get(workerPort, '/api/alpha/ping')).status).toBe(404);
  });

  test('the worker starts the queue on listen; the api does not', async () => {
    const calls: string[] = [];
    const fake: QueueCapability = {
      enqueue: async () => ({ id: null, enqueued: true }),
      process() {},
      async start() {
        calls.push('start');
      },
      async stop() {
        calls.push('stop');
      },
    };
    const queueMod = provider('queue-x', 'queue', fake);
    const api = await boot({ modules: [queueMod] });
    await api.listen(port());
    expect(calls).toEqual([]);
    await api.close();
    expect(calls).toEqual([]);
    const worker = await boot({ modules: [queueMod], process: 'worker' });
    await worker.listen(port());
    expect(calls).toEqual(['start']);
    await worker.close();
    expect(calls).toEqual(['start', 'stop']);
  });

  test('close: queue, shutdown hooks in reverse setup order, app, then database; and it is idempotent', async () => {
    const trace: string[] = [];
    const fake: QueueCapability = {
      enqueue: async () => ({ id: null, enqueued: true }),
      process() {},
      async start() {},
      async stop() {
        const up = await fetch(`http://localhost:${listenPort}/health`).then(
          () => true,
          () => false
        );
        trace.push(up ? 'queue.stop (listener still open)' : 'queue.stop');
      },
    };
    const listenPort = port();
    const { ns } = fakeDb(trace);
    const stack = await createStack({
      process: 'worker',
      db: ns,
      env: { DATABASE_URL: 'x' },
      modules: [
        provider('queue-x', 'queue', fake, {}, trace),
        mod('aaa', { requires: ['queue'] }, ctx =>
          ctx.onShutdown(() => void trace.push('hook:aaa'))
        ),
        mod('bbb', { requires: ['queue'] }, ctx => {
          ctx.onShutdown(async () => void trace.push('hook:bbb'));
          ctx.onShutdown(() => {
            throw new Error('a hook may fail');
          });
        }),
      ],
    });
    stacks.push(stack);
    const p = listenPort;
    await stack.listen(p);
    const closes = [stack.close(), stack.close()];
    expect(closes[0]).toBe(closes[1]);
    await Promise.all(closes);
    await stack.close();
    expect(trace).toEqual(['setup:queue-x', 'queue.stop', 'hook:bbb', 'hook:aaa', 'db.close']);
    await expect(fetch(`http://localhost:${p}/health`)).rejects.toThrow();
  });

  test('a failing shutdown hook is logged with its module and error text', async () => {
    const { lines, logger } = quietLogger();
    const stack = await boot({
      modules: [
        mod('alpha', {}, ctx =>
          ctx.onShutdown(() => {
            throw new Error('release failed');
          })
        ),
      ],
      logger,
    });
    await stack.close();
    const line = lines.find(([l, m]) => l === 'error' && m.includes('release failed'))!;
    expect(line[1]).toContain('Shutdown hook of module "alpha" failed: Error: release failed');
  });

  test('close works when listen was never called', async () => {
    const trace: string[] = [];
    const { ns } = fakeDb(trace);
    const stack = await createStack({
      process: 'api',
      db: ns,
      env: { DATABASE_URL: 'x' },
      modules: [],
    });
    await stack.close();
    expect(trace).toEqual(['db.close']);
  });

  test('app.close() called by MoroJS itself runs the same shutdown sequence', async () => {
    const trace: string[] = [];
    const { ns } = fakeDb(trace);
    const stack = await createStack({
      process: 'api',
      db: ns,
      env: { DATABASE_URL: 'x' },
      modules: [mod('alpha', {}, ctx => ctx.onShutdown(() => void trace.push('hook')))],
    });
    await stack.app.close();
    expect(trace).toEqual(['hook', 'db.close']);
  });

  test('listen twice is an error', async () => {
    const stack = await boot({ modules: [] });
    await stack.listen(port());
    await expect(stack.listen(port())).rejects.toThrow('already called');
  });
});
