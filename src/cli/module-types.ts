// The module registry — fine-grained, à la carte features you `add` to an existing
// project (vs. stacks, which scaffold a whole app). `morojs-stacks add auth` copies
// a real, owned, functional module into src/modules/<name>, merges its deps + env,
// and wires it into the app entry. Modules compose: `add auth`, then `add billing`.

/** An option a module needs on the app entry's `createApp({ ... })` call. */
export interface ModuleAppOption {
  /** Option key, e.g. `websocket`. */
  key: string;
  /** Source text of the option's value, e.g. `{ adapter: new SocketIOAdapter() }`. */
  value: string;
  /** Named `@morojs/moro` exports the value uses; added to the entry's imports. */
  moroImports?: string[];
}

export interface ModuleWiring {
  /** Import lines to add near the top of the app entry. */
  imports: string[];
  /** Setup lines to add after `const config = app.getConfig()` / `createApp()`. */
  setup: string[];
  /**
   * Options to merge into the entry's `createApp(...)` call, for features that
   * can only be switched on when the app is created. A call that already sets
   * the key keeps its own value.
   */
  appOptions?: ModuleAppOption[];
}

export interface ModuleManifest {
  /** Module id, e.g. `auth`. */
  name: string;
  /** One-line summary. */
  description: string;
  /** Catalog grouping. */
  category: string;
  /** npm dependencies to add to the project's package.json. */
  dependencies: Record<string, string>;
  /** npm devDependencies to add (e.g. `@types/*` for typed modules). */
  devDependencies?: Record<string, string>;
  /** `.env` keys -> example values to append. */
  env: Record<string, string>;
  /** How to wire the module into the app entry. */
  wiring: ModuleWiring;
  /** Notes shown after adding. */
  postAddNotes?: string[];
}

export interface AddOutcome {
  module: string;
  /** Project-relative file paths written. */
  written: string[];
  /** Dependencies added (name -> version). */
  dependencies: Record<string, string>;
  /** Env keys appended. */
  envKeys: string[];
  /** True if the app entry was auto-wired; false if the user must wire manually. */
  wired: boolean;
  /**
   * What happened to each `createApp(...)` option the module needs: `added` (merged
   * into the call), `kept` (the call already set the key and was not changed) or
   * `manual` (the call could not be edited; the notes say what to add).
   */
  appOptions: Array<{ key: string; state: 'added' | 'kept' | 'manual' }>;
  notes: string[];
}
