// Types shared by every CLI command; see docs/spec/cli.md and docs/spec/lockfile-and-registry.md.
import type { Manifest } from '../kit/manifest.js';

export type PackageManager = 'pnpm' | 'npm';
export type ProjectDialect = 'postgres' | 'mysql' | 'sqlite';

/** Every database a project can choose, in the order prompts and messages list them. */
export const PROJECT_DIALECTS: readonly ProjectDialect[] = ['postgres', 'mysql', 'sqlite'];

/** `moro.stack.json`: what the project chose. */
export interface StackFile {
  name: string;
  /** Version of the kit the project was created with. */
  stacks: string;
  packageManager: PackageManager;
  database: ProjectDialect;
  /** slot → provider module name */
  providers: Record<string, string>;
  /** Installed feature modules, in install order. */
  modules: string[];
  /** registry name → URL or local path; `default` is used for bare module names. */
  registries: Record<string, string>;
}

export type ModuleSource =
  | { type: 'registry'; registry: string }
  | { type: 'url'; url: string }
  | { type: 'path'; path: string };

export interface LockedModule {
  version: string;
  source: ModuleSource;
  /** Integrity of the payload as installed. */
  integrity: string;
  /** Path relative to the module folder → `sha256-<base64>` of the file as installed. */
  files: Record<string, string>;
}

/** `moro.lock.json`: what was installed. */
export interface LockFile {
  lockfileVersion: 1;
  modules: Record<string, LockedModule>;
}

export interface PayloadFile {
  /** Relative to the module folder, with forward slashes. */
  path: string;
  /** `sha256-<base64>` of the LF-normalized content. */
  sha256: string;
  content: string;
}

/** What a module source resolves to, and what a registry serves for one version. */
export interface ModulePayload {
  manifest: Manifest;
  /** Covers the manifest and every file hash. */
  integrity: string;
  files: PayloadFile[];
}

export interface InstalledModule {
  name: string;
  /** Absolute path to `modules/<name>`. */
  dir: string;
  manifest: Manifest;
  /** Missing when the folder exists but was not installed by the CLI. */
  locked?: LockedModule;
}

export interface Project {
  /** Absolute path to the folder holding `moro.stack.json`. */
  root: string;
  stack: StackFile;
  lock: LockFile;
  /** Every installed module, providers included, sorted by name. */
  modules: InstalledModule[];
}

/** One entry of a registry's `index.json`. */
export interface RegistryIndexModule {
  name: string;
  kind: 'feature' | 'provider';
  slot?: string;
  title?: string;
  description: string;
  latest: string;
  versions: string[];
  /** Per version, the kit range it needs. Absent in registries built before 1.1.0. */
  kitRanges?: Record<string, string>;
  provides: string[];
  requires: string[];
  databases: string[];
  publisher: string;
}

export interface RegistryStack {
  name: string;
  title?: string;
  description: string;
  providers: Record<string, string>;
  modules: string[];
}

export interface RegistryIndex {
  registryVersion: 1;
  modules: RegistryIndexModule[];
  stacks: { name: string; title?: string; description: string }[];
}

/** Files that are derived and therefore never part of a payload or the lockfile. */
export const GENERATED_MODULE_FILES: readonly string[] = [
  'contract/package.json',
  'server/package.json',
  'web/package.json',
];

export const STACK_FILE = 'moro.stack.json';
export const LOCK_FILE = 'moro.lock.json';
export const DEFAULT_REGISTRY = 'https://morojs.com/r';
