'use client';
// Client-side bindings: the provider and the hooks. A server component renders `ShellProvider`
// (through a thin 'use client' wrapper in the project, because `shell` holds functions) and reads
// the same data with `getSession()` and `getT()` instead.
import {
  Suspense,
  createContext,
  lazy,
  useContext,
  useMemo,
  type ComponentType,
  type ReactNode,
} from 'react';
import { createT, hasPermission } from '../index.js';
import type { Messages, Shell, ShellSession, Translate } from '../types.js';
import { warnMissing } from './warn.js';

interface ShellContextValue {
  shell: Shell;
  session: ShellSession;
  messages: Messages;
  locale: string;
  t: Translate;
}

// Kept on globalThis so two installed copies of this package (a package manager can make one per
// peer-dependency set) still share one context instead of silently splitting the tree in two.
const CONTEXT_KEY = Symbol.for('@morojs/stacks/web/react/context');
type Holder = { [CONTEXT_KEY]?: ReturnType<typeof createContext<ShellContextValue | null>> };
const Context = ((globalThis as Holder)[CONTEXT_KEY] ??= createContext<ShellContextValue | null>(
  null
));

export interface ShellProviderProps {
  shell: Shell;
  session: ShellSession;
  messages: Messages;
  locale?: string;
  children?: ReactNode;
}

export function ShellProvider({
  shell,
  session,
  messages,
  locale = 'en',
  children,
}: ShellProviderProps) {
  const value = useMemo<ShellContextValue>(
    () => ({ shell, session, messages, locale, t: createT(messages, { onMissing: warnMissing }) }),
    [shell, session, messages, locale]
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

function useShellContext(): ShellContextValue {
  const value = useContext(Context);
  if (!value) {
    throw new Error(
      'The shell hooks need a <ShellProvider> above them; the (app) layout renders one.'
    );
  }
  return value;
}

export const useShell = (): Shell => useShellContext().shell;
export const useSession = (): ShellSession => useShellContext().session;
export const useT = (): Translate => useShellContext().t;
export const useLocale = (): string => useShellContext().locale;
/** Presentation only; the api enforces every permission. */
export function usePermission(permission: string): boolean {
  return hasPermission(useShellContext().session, permission);
}

// One lazy component per loader, or every render would start a new load.
const lazyFills = new WeakMap<object, ComponentType<Record<string, unknown>>>();
function lazyFill(
  loader: () => Promise<{ default: unknown }>
): ComponentType<Record<string, unknown>> {
  let component = lazyFills.get(loader);
  if (!component) {
    component = lazy(loader as () => Promise<{ default: ComponentType<Record<string, unknown>> }>);
    lazyFills.set(loader, component);
  }
  return component;
}

/** `<Slot>` for client components: the same fills, resolved from the provider. */
export function ClientSlot({ name, props }: { name: string; props?: Record<string, unknown> }) {
  const { shell, session } = useShellContext();
  const fills = shell.fills(name, session);
  if (fills.length === 0) return null;
  return (
    <>
      {fills.map(fill => {
        const Fill = lazyFill(fill.component);
        return (
          <Suspense key={`${fill.module}/${fill.id}`} fallback={null}>
            <Fill {...props} />
          </Suspense>
        );
      })}
    </>
  );
}
