// Server-side bindings: no directive, so a server component can import them. They read per-request
// state built on first use, so a page or a slot fill needs no props and no setup to reach the session.
import { cache, type ComponentType } from 'react';
import { createT } from '../index.js';
import type { Messages, Shell, ShellSession, Translate } from '../types.js';
import { warnMissing } from './warn.js';

/** What `createServerClient` needs: the in-cluster api address (with `/api`) and the request's headers. */
export interface ServerClientOptions {
  baseUrl: string;
  headers: { get(name: string): string | null | undefined };
  /** Set by `serverClientOptions()` when a 401 should send the visitor to sign in. */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
}

export interface ShellState {
  shell: Shell;
  /** Called at most once per request: the package memoises it. */
  session: () => Promise<ShellSession>;
  messages: () => Promise<Messages>;
  locale?: () => Promise<string>;
  client: () => Promise<ServerClientOptions>;
  /**
   * Called, with the module-declared sign-in path, when an api call made during a server render
   * answers 401. Throw the framework's redirect to send the visitor to sign in; return normally to
   * leave the 401 as an `ApiError` (for instance when the page is the sign-in page itself).
   */
  onUnauthorized?: (signInPath: string) => void | Promise<void>;
}

// Next.js renders only the segments that changed on a client-side navigation, in a request of its
// own, so the root layout is not there to set anything up. The project therefore registers a
// factory once, when the server loads, and each request builds its state from it on first use.
//
// A dependency tree can put two copies of this package in one process (a package manager makes one
// per peer-dependency set), and the project's layouts and a module's pages may then import
// different ones. So everything that must be shared, the factory and the per-request caches,
// lives on globalThis under Symbol.for keys, and whichever copy loads first creates it. The values
// themselves are only ever held by those React caches, which are scoped to one request.
const REGISTRY_KEY = Symbol.for('@morojs/stacks/web/react/server');
interface Registry {
  factory?: () => ShellState;
  /** Called when a factory is registered, for renders that got ahead of it. */
  waiters: Array<() => void>;
  /** Holds the state built from the factory for the request being rendered. */
  built: () => { state?: ShellState };
  /** Holds the state a caller set by hand for the request being rendered. */
  store: () => { current?: ShellState };
}
type Holder = { [REGISTRY_KEY]?: Registry };

/** Runs `fn` once and hands every later caller the same promise. */
function once<T>(fn: () => Promise<T>): () => Promise<T> {
  let value: Promise<T> | undefined;
  return () => (value ??= fn());
}

// `cache` is scoped to one render of one request, so what these hold is never seen by another
// request. Outside a render (a route handler) it does not memoise at all, which is slower, not wrong.
const createRegistry = (): Registry => ({
  waiters: [],
  built: cache((): { state?: ShellState } => ({})),
  store: cache((): { current?: ShellState } => ({})),
});

const registry = ((globalThis as Holder)[REGISTRY_KEY] ??= createRegistry());

/**
 * Registers how to build the shell state for a request. Call it once at module load (the
 * project's `src/request.ts` does); the factory runs once per request, on first use, and is
 * handed nothing, so it reads the request through `next/headers` like any server code.
 */
export function registerShellState(factory: () => ShellState): void {
  registry.factory = factory;
  for (const wake of registry.waiters.splice(0)) wake();
}

/** Sets this request's state by hand. Optional: a registered factory supplies it otherwise. */
export function provideShellState(state: ShellState): void {
  registry.store().current = state;
}

function currentState(): ShellState | undefined {
  const given = registry.store().current;
  if (given) return given;
  const box = registry.built();
  if (!box.state && registry.factory) {
    const made = registry.factory();
    const locale = made.locale;
    box.state = {
      shell: made.shell,
      session: once(made.session),
      messages: once(made.messages),
      locale: locale && once(locale),
      client: once(made.client),
      onUnauthorized: made.onUnauthorized,
    };
  }
  return box.state;
}

const MISSING =
  'The shell state is not available. The project must call registerShellState() once at startup (apps/web/src/request.ts does).';

export function getShellState(): ShellState {
  const state = currentState();
  if (!state) throw new Error(MISSING);
  return state;
}

// Next.js loads the layouts of the matched route (the project's registration lives behind one)
// while it renders, which can overlap with the first page of a freshly started server. The async
// helpers give registration a moment to land instead of failing a request that would succeed.
async function readyState(): Promise<ShellState | undefined> {
  const state = currentState();
  if (state || registry.factory) return state;
  await new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 3000);
    timer.unref?.();
    registry.waiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  return currentState();
}

async function requireState(): Promise<ShellState> {
  const state = await readyState();
  if (!state) throw new Error(MISSING);
  return state;
}

export const getShell = (): Shell => getShellState().shell;
export const getSession = async (): Promise<ShellSession> => (await requireState()).session();
export const getLocale = async (): Promise<string> =>
  (await (await requireState()).locale?.()) ?? 'en';

/** `t(key, values?)` for server components. */
export async function getT(): Promise<Translate> {
  return createT(await (await requireState()).messages(), { onMissing: warnMissing });
}

/**
 * Options for `createServerClient` from `@morojs/client/http`, so a module page calls its own
 * contract without knowing where the api lives:
 *
 *   const api = createServerClient({ demo: contract }, await serverClientOptions());
 */
export async function serverClientOptions(): Promise<ServerClientOptions> {
  const state = await requireState();
  const options = await state.client();
  const signIn = state.shell.signInPath();
  const unauthorized = state.onUnauthorized;
  if (!signIn || !unauthorized) return options;
  const inner = options.fetch ?? globalThis.fetch;
  // Next.js layouts and pages render in the same pass, so a signed-out visitor's page still runs
  // its api calls before the layout's redirect lands. A redirect thrown from this fetch would be
  // wrapped by the client into a network `ApiError`, so the 401 response is handed back with a
  // body reader that raises it instead: the client reads the body outside that wrapper, and the
  // framework sees its own redirect error. Only the awaited call of a server render gets this;
  // a browser client is built from its own options and keeps the `ApiError`.
  return {
    ...options,
    fetch: async (input, init) => {
      const res = await inner(input, init);
      if (res.status !== 401) return res;
      return new Proxy(res, {
        get(target, prop) {
          if (prop === 'text') {
            return async () => {
              await unauthorized(signIn);
              return target.text();
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
  };
}

/** Renders every fill of `name` the caller may see, in order; nothing when there are none. */
export async function Slot({ name, props }: { name: string; props?: Record<string, unknown> }) {
  const state = await readyState();
  // With no state at all (a test, a route handler) there are simply no fills.
  if (!state) return null;
  const session = await state.session();
  const fills = state.shell.fills(name, session);
  if (fills.length === 0) return null;
  const loaded = await Promise.all(fills.map(f => f.component()));
  return (
    <>
      {fills.map((fill, i) => {
        const Fill = loaded[i].default as ComponentType<Record<string, unknown>>;
        return <Fill key={`${fill.module}/${fill.id}`} {...props} />;
      })}
    </>
  );
}
