// What `pack` reports. Every check lists every problem it found; nothing stops at the first.
import type { PackageManager } from '../types.js';

export type CheckStatus = 'pass' | 'fail' | 'not-run' | 'skipped';

export interface Finding {
  message: string;
  file?: string;
  line?: number;
}

export interface PackStep {
  name: string;
  status: 'pass' | 'fail' | 'skipped';
  detail?: string;
  ms: number;
}

export interface PackCheck {
  id: string;
  title: string;
  status: CheckStatus;
  findings: Finding[];
  /** Things worth knowing that do not fail the check. */
  notes: string[];
  /** The stages of a run on one dialect. */
  steps?: PackStep[];
  ms: number;
}

export interface PackResult {
  ok: boolean;
  /** Undefined when the manifest could not be read. */
  module?: string;
  version?: string;
  dir: string;
  checks: PackCheck[];
  skippedRun: boolean;
  /** Present when `out` was given and every check passed. */
  published?: { registry: string; version: string };
}

export interface PackOptions {
  dir: string;
  /** Registry folder the version is added to when every check passes. */
  out?: string;
  /** Registry (URL or folder) to compare against and to resolve capability providers from. */
  registry?: string;
  /** Dialects to run on (default: every dialect of the manifest that can run here). */
  dialects?: string[];
  skipRun?: boolean;
  requireAllDialects?: boolean;
  /** Keep the temporary projects for inspection. */
  keep?: boolean;
  packageManager?: PackageManager;
  /** Use local checkouts of this package, `@morojs/moro` and `@morojs/client`, as `create --link`. */
  link?: boolean;
  linkMoro?: string;
  linkClient?: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Parent folder for the temporary projects (default: the OS temp folder). */
  scratchDir?: string;
  onProgress?: (message: string) => void;
}
