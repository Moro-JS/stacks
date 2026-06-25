// The module registry — fine-grained, à la carte features you `add` to an existing
// project (vs. stacks, which scaffold a whole app). `morojs-stacks add auth` copies
// a real, owned, functional module into src/modules/<name>, merges its deps + env,
// and wires it into the app entry. Modules compose: `add auth`, then `add billing`.

export interface ModuleWiring {
  /** Import lines to add near the top of the app entry. */
  imports: string[];
  /** Setup lines to add after `const config = app.getConfig()` / `createApp()`. */
  setup: string[];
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
  notes: string[];
}
