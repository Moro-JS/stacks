// The shell runtime: plain TypeScript, no React and no DOM, safe to import anywhere.
// Published as `@morojs/stacks/web`; the React bindings are `@morojs/stacks/web/react`.
export { defineWebModule, WebModuleError } from './module.js';
export { createShell, hasPermission } from './shell.js';
export { createT, resolveLocale } from './messages.js';
export type { ResolveLocaleInput, TranslateOptions } from './messages.js';
export type {
  FillLoader,
  Messages,
  MessagesModule,
  NavItem,
  ResolvedFill,
  ResolvedNavItem,
  ResolvedSettingsPanel,
  SettingsGroups,
  SettingsPanel,
  SettingsScope,
  Shell,
  ShellSession,
  SlotFill,
  Translate,
  WebModule,
  WebModuleDefinition,
} from './types.js';
