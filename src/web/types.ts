// Types shared by module web packages, the shell runtime and the React bindings.
// Plain TypeScript: no React and no DOM, so a register file can import it anywhere.

/** Message catalog: key -> text. Keys are `<module>.<key>`; the shell's own start with `shell.`. */
export type Messages = Record<string, string>;

/** What a lazy catalog import resolves to: the JSON module itself. */
export type MessagesModule = { default: Messages };

/** A lazy import of a component module whose default export is the component. */
export type FillLoader = () => Promise<{ default: unknown }>;

export interface NavItem {
  /** Unique within the module. */
  id: string;
  /** A message key. */
  label: string;
  href: string;
  /** A name from the shell's icon set; unknown names fall back to a plain glyph. */
  icon?: string;
  /** Ascending; default 100. */
  order?: number;
  /** Shown only to callers who hold it (or `'*'`). Presentation only: the api enforces it. */
  permission?: string;
}

/** `auto` is listed under the organisation when the session has one, and as personal otherwise. */
export type SettingsScope = 'user' | 'org' | 'auto';

export interface SettingsPanel {
  id: string;
  label: string;
  href: string;
  /** `user` panels are personal; `org` panels appear only when the request is for an organisation. */
  scope: SettingsScope;
  order?: number;
  permission?: string;
}

export interface SlotFill {
  /** `shell.header`, or `<module>.<name>` for a slot another module defines. */
  slot: string;
  /** Unique within the module and slot. */
  id: string;
  component: FillLoader;
  order?: number;
  permission?: string;
}

export interface WebModuleDefinition {
  name: string;
  nav?: NavItem[];
  settings?: SettingsPanel[];
  fills?: SlotFill[];
  /** One lazy catalog import per locale. */
  messages?: Record<string, () => Promise<MessagesModule>>;
  /** Set by the module that provides identity: where signed-out visitors are sent. */
  signInPath?: string;
}

/** A validated module definition. */
export interface WebModule {
  readonly name: string;
  readonly nav: readonly NavItem[];
  readonly settings: readonly SettingsPanel[];
  readonly fills: readonly SlotFill[];
  readonly messages: Readonly<Record<string, () => Promise<MessagesModule>>>;
  readonly signInPath?: string;
}

/** What `GET /api/stack/session` returns. */
export interface ShellSession {
  user: { id: string; email: string; name: string | null } | null;
  org: { id: string; role: string } | null;
  permissions: string[];
}

export type ResolvedNavItem = NavItem & { module: string };
/** `scope` is the group the panel landed in for this session, never `auto`. */
export type ResolvedSettingsPanel = Omit<SettingsPanel, 'scope'> & {
  module: string;
  scope: 'user' | 'org';
};
export type ResolvedFill = SlotFill & { module: string };

export interface SettingsGroups {
  user: ResolvedSettingsPanel[];
  org: ResolvedSettingsPanel[];
}

export interface Shell {
  readonly modules: readonly WebModule[];
  nav(session: ShellSession): ResolvedNavItem[];
  settings(session: ShellSession): SettingsGroups;
  fills(slot: string, session: ShellSession): ResolvedFill[];
  signInPath(): string | undefined;
  /** Every module's catalog for `locale` (falling back to `en`), then `overrides`. */
  loadMessages(locale: string, overrides?: Messages): Promise<Messages>;
  /**
   * `messages` without the text that only items this session cannot see use, so a hidden
   * feature's wording is not sent to the browser.
   */
  visibleMessages(messages: Messages, session: ShellSession): Messages;
}

export type Translate = (key: string, values?: Record<string, string | number>) => string;
