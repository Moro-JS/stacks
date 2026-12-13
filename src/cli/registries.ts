// Registry locations, including `bundled`: the module sources shipped inside this package, built
// on the fly into a temporary registry.
import { rmSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findProjectRoot, loadProject, saveStackFile } from './project.js';
import { NotInProjectError } from './errors.js';
import { buildRegistry } from './registry/build.js';
import type { Project } from './types.js';

export const BUNDLED_REGISTRY = 'bundled';

// registry/ sits next to dist/ and src/ in the package, so two levels up from either.
const BUNDLED_SOURCE = fileURLToPath(new URL('../../registry', import.meta.url));

let bundled: Promise<string> | undefined;
let bundledPath: string | undefined;
let signalHandlers: [NodeJS.Signals, () => void][] = [];

function removeBundled(): void {
  if (bundledPath) rmSync(bundledPath, { recursive: true, force: true });
  bundledPath = undefined;
}

function onExit(): void {
  removeBundled();
}

/** Removes the folder and resets the cache; also called by the CLI when a run ends. */
export function disposeBundledRegistry(): void {
  removeBundled();
  bundled = undefined;
  process.off('exit', onExit);
  for (const [sig, fn] of signalHandlers) process.off(sig, fn);
  signalHandlers = [];
}

/**
 * Builds the bundled registry once per process and returns its folder. The folder is removed on
 * every exit path: a normal return (`disposeBundledRegistry`), process exit, SIGINT and SIGTERM.
 */
export function bundledRegistryDir(): Promise<string> {
  bundled ??= (async () => {
    const out = await mkdtemp(join(tmpdir(), 'morojs-stacks-bundled-'));
    bundledPath = out;
    process.once('exit', onExit);
    for (const sig of ['SIGINT', 'SIGTERM'] as const) {
      const fn = (): void => {
        removeBundled();
        // A listener suppresses the default death; restore it unless someone else handles the signal.
        if (process.listenerCount(sig) === 1) {
          process.off(sig, fn);
          process.kill(process.pid, sig);
        }
      };
      process.on(sig, fn);
      signalHandlers.push([sig, fn]);
    }
    try {
      await buildRegistry({ from: BUNDLED_SOURCE, out });
    } catch (err) {
      disposeBundledRegistry();
      throw err;
    }
    return out;
  })();
  return bundled;
}

/** `bundled` becomes its folder; everything else is returned unchanged. */
export async function resolveRegistry(value: string): Promise<string> {
  return value === BUNDLED_REGISTRY ? bundledRegistryDir() : value;
}

/** What `create` stores: URLs and `bundled` as given, local folders as absolute paths. */
export function storableRegistry(value: string, cwd: string): string {
  if (value === BUNDLED_REGISTRY || /^https?:\/\//i.test(value)) return value;
  return isAbsolute(value) ? value : resolve(cwd, value);
}

/**
 * Runs `fn` with the project loaded and `bundled` registries swapped for their folders. The
 * install functions save moro.stack.json themselves, so the stored value is put back afterwards.
 */
export async function withProject<T>(
  cwd: string,
  fn: (project: Project) => Promise<T>
): Promise<T> {
  const root = findProjectRoot(cwd);
  if (!root) throw new NotInProjectError(cwd);
  const disk = await loadProject(root);
  const stored = disk.stack.registries;
  const usesBundled = Object.values(stored).includes(BUNDLED_REGISTRY);
  const registries = Object.fromEntries(
    await Promise.all(Object.entries(stored).map(async ([k, v]) => [k, await resolveRegistry(v)]))
  );
  try {
    return await fn({ ...disk, stack: { ...disk.stack, registries } });
  } finally {
    if (usesBundled) {
      const now = await loadProject(root);
      await saveStackFile(root, { ...now.stack, registries: stored });
    }
  }
}
