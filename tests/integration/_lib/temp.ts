// Scratch space for the integration runners. One root folder per run in the OS temp directory,
// removed when the run ends (success, failure, throw, exit or SIGINT/SIGTERM) unless a failed run
// is started with --keep. Every child process a runner starts is registered here and stopped on
// every one of those paths, so a run cannot leave a server, worker or database client behind.
import type { ChildProcess } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
export const FAILURES_DIR = join(REPO, 'tests/.tmp/failures');
const STALE_MS = 2 * 60 * 60 * 1000;
const KEEP_FAILURES = 5;

type Tracked = ChildProcess | { child: ChildProcess };

export interface RunTemp {
  /** The run's one folder in the OS temp directory (real path). */
  readonly root: string;
  /** True when `--keep` was passed: a failed run leaves `root` in place. */
  readonly keep: boolean;
  /** `join(root, ...parts)`. */
  dir(...parts: string[]): string;
  /** Registers a started process (and its process group); returns it unchanged. */
  track<T extends Tracked>(proc: T): T;
  /** Runs when the run ends or is interrupted, before `root` is removed (drop databases here). */
  onCleanup(fn: () => unknown | Promise<unknown>): void;
  /** Keeps `root` even when the run succeeds (for runners whose `--keep` leaves a cluster up). */
  retain(): void;
  /** Copies files or folders worth keeping to tests/.tmp/failures/<runner>-<timestamp>/. */
  capture(paths: string[]): string | undefined;
  /** Stops children, runs cleanups, removes `root` (kept for a failed run with --keep). */
  finish(failed: boolean, capture?: string[]): Promise<void>;
}

// Process-wide, so helpers that spawn (cli-project/lib.ts `start`) need no handle on the run.
const children = new Set<ChildProcess>();

/** Registers a started process; it is killed (with its process group) when the run ends. */
export function trackChild<T extends Tracked>(proc: T): T {
  children.add('child' in proc ? proc.child : proc);
  return proc;
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      /* not a group leader, or already gone */
    }
  }
}

/** Resolves when every registered child has exited, or after `ms`. */
async function childrenGone(ms: number): Promise<void> {
  const end = Date.now() + ms;
  const alive = (c: ChildProcess): boolean => c.exitCode === null && c.signalCode === null;
  while (Date.now() < end && [...children].some(alive)) {
    await new Promise(r => setTimeout(r, 50));
  }
}

/** Removes `morojs-stacks-<runner>-*` folders older than two hours: leftovers of a killed run. */
export function sweepStale(runner: string): void {
  const prefix = `morojs-stacks-${runner}-`;
  for (const name of readdirSync(tmpdir())) {
    if (!name.startsWith(prefix)) continue;
    const path = join(tmpdir(), name);
    try {
      if (Date.now() - statSync(path).mtimeMs > STALE_MS)
        rmSync(path, { recursive: true, force: true });
    } catch {
      /* removed by someone else meanwhile */
    }
  }
}

function pruneFailures(): void {
  if (!existsSync(FAILURES_DIR)) return;
  const dirs = readdirSync(FAILURES_DIR)
    .map(n => ({ n, t: statSync(join(FAILURES_DIR, n)).mtimeMs }))
    .sort((a, b) => b.t - a.t);
  for (const { n } of dirs.slice(KEEP_FAILURES)) {
    rmSync(join(FAILURES_DIR, n), { recursive: true, force: true });
  }
}

/** Creates the run's root, sweeps stale roots of this runner and installs the exit handlers. */
export function beginRun(runner: string): RunTemp {
  sweepStale(runner);
  const root = realpathSync(mkdtempSync(join(tmpdir(), `morojs-stacks-${runner}-`)));
  const keep = process.argv.includes('--keep');
  const cleanups: (() => unknown | Promise<unknown>)[] = [];
  let finished = false;
  let retained = false;

  // A killed process can still be writing for a moment (a package manager's cache, a database's
  // journal), which makes a recursive remove fail with ENOTEMPTY; retry instead of giving up.
  const removeRoot = (): void => {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (err) {
      console.error(
        `Could not remove ${root}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };
  const killAll = (): void => {
    for (const c of children) killTree(c);
  };
  const runCleanups = async (): Promise<void> => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        await fn();
      } catch (err) {
        console.error(`cleanup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  // Last line of defence for process.exit(), uncaught errors and anything that skips finish().
  process.on('exit', code => {
    killAll();
    if (retained || (keep && code !== 0)) {
      console.error(`Kept ${root}`);
      return;
    }
    removeRoot();
  });
  for (const [sig, num] of [
    ['SIGINT', 2],
    ['SIGTERM', 15],
    ['SIGHUP', 1],
  ] as const) {
    process.on(sig, () => {
      if (finished) return;
      finished = true;
      console.error(`\n${sig}: stopping children and cleaning up`);
      killAll();
      const give = setTimeout(() => process.exit(128 + num), 60_000);
      void (async () => {
        await childrenGone(5000);
        await runCleanups();
        // Removed here, not left to the exit handler, so a slow remove is not cut short.
        if (!retained && !keep) removeRoot();
      })().finally(() => {
        clearTimeout(give);
        process.exit(128 + num);
      });
    });
  }

  const capture = (paths: string[]): string | undefined => {
    const found = paths.filter(existsSync);
    if (found.length === 0) return undefined;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const out = join(FAILURES_DIR, `${runner}-${stamp}`);
    mkdirSync(out, { recursive: true });
    for (const p of found) {
      cpSync(p, join(out, basename(p)), {
        recursive: true,
        filter: src => !src.split('/').includes('node_modules'),
      });
    }
    pruneFailures();
    console.error(`Failure files copied to ${out}`);
    return out;
  };

  return {
    root,
    keep,
    dir: (...parts) => join(root, ...parts),
    track: trackChild,
    onCleanup: fn => void cleanups.push(fn),
    retain: () => {
      retained = true;
    },
    capture,
    finish: async (failed, paths = []) => {
      finished = true;
      if (failed && paths.length > 0) capture(paths);
      killAll();
      if (!(failed && keep)) await runCleanups();
      if (retained || (failed && keep)) console.error(`Kept ${root} (--keep)`);
      else removeRoot();
    },
  };
}
