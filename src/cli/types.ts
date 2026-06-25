// Types shared by the CLI scaffolder and each stack's template. A stack's
// `template` produces the *owned* surface (routes, schema, env, example modules,
// tests) that USES the runtime preset — the "both, layered" model from the
// stacks strategy.
import type { StackRuntime } from '../contract/types.js';

export type ScaffoldDatabase = 'postgres' | 'mysql' | 'sqlite' | 'mongodb' | 'none';

export type PackageManager = 'npm' | 'yarn' | 'pnpm';

/** Inputs available to a stack template when scaffolding a project. */
export interface ScaffoldContext {
  /** Project (and npm package) name. */
  projectName: string;
  /** Target runtime. */
  runtime: StackRuntime;
  /** Selected database (templates adapt connection + deps). */
  database: ScaffoldDatabase;
  /** Package manager (affects lockfile + run-script hints). */
  packageManager: PackageManager;
  /** Version of `@morojs/stacks` to depend on. */
  stackVersion: string;
  /** Version range of `@morojs/moro` to depend on. */
  moroVersion: string;
}

/** A single file the template wants written, relative to the project root. */
export interface GeneratedFile {
  path: string;
  content: string;
}

/** Everything a stack template contributes to the generated project. */
export interface ScaffoldResult {
  /** Files to write (paths relative to project root). */
  files: GeneratedFile[];
  /** Runtime dependencies to add to package.json. */
  dependencies: Record<string, string>;
  /** Dev dependencies to add to package.json. */
  devDependencies: Record<string, string>;
  /** Extra npm scripts to merge into package.json. */
  scripts: Record<string, string>;
  /** `.env` keys -> example values (also emitted to `.env.example`). */
  env: Record<string, string>;
  /** Notes shown to the user after scaffolding (e.g. "run migrations"). */
  postInstallNotes?: string[];
}

/** A stack template: pure function from context to generated surface. */
export type StackTemplate = (ctx: ScaffoldContext) => ScaffoldResult;
