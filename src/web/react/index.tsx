// React bindings, published as `@morojs/stacks/web/react`.
//
// Server components: `Slot`, `getT`, `getSession`, `serverClientOptions`, `registerShellState`.
// Client components: `ShellProvider`, `useT`, `useSession`, `usePermission`, `useShell`, `ClientSlot`.
// The client half lives in a 'use client' module, so importing from here is safe on both sides.
export {
  ClientSlot,
  ShellProvider,
  useLocale,
  usePermission,
  useSession,
  useShell,
  useT,
} from './client.js';
export type { ShellProviderProps } from './client.js';
export {
  Slot,
  getLocale,
  getSession,
  getShell,
  getShellState,
  getT,
  provideShellState,
  registerShellState,
  serverClientOptions,
} from './server.js';
export type { ServerClientOptions, ShellState } from './server.js';
export { warnMissing } from './warn.js';
