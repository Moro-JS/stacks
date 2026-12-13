// `deploy images`: build the server and web images from the project root (docs/spec/deploy-units.md).
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, copyFile, mkdir, readdir, rm } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { InputError } from './errors.js';
import { dockerAvailable, runChecked } from './proc.js';
import { findProjectRoot, loadProject } from './project.js';
import { SQLITE_KUBERNETES_FIX, SQLITE_NO_KUBERNETES } from './sqlite.js';

export interface DeployImagesOptions {
  cwd?: string;
  /** Image tag; default `latest`. */
  tag?: string;
  /** Push both images after building them. */
  push?: boolean;
  /** Prefix for the image names, e.g. `ghcr.io/acme`. */
  registry?: string;
  onProgress?: (message: string) => void;
  /** Receives Docker's output as it arrives. */
  onOutput?: (chunk: string) => void;
}

export interface BuiltImage {
  unit: 'server' | 'web';
  /** The full reference, as built and pushed. */
  ref: string;
  bytes: number;
  pushed: boolean;
  ms: number;
}

export interface DeployImagesResult {
  root: string;
  tag: string;
  images: BuiltImage[];
  /** Tarballs of linked local checkouts copied into the build context. */
  vendored: string[];
}

/** Where linked tarballs are copied for the build; the Dockerfiles read it. */
export const VENDOR_DIR = '.deploy-vendor';

const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const REGISTRY = /^[a-z0-9]+([._:-][a-z0-9]+)*(\/[a-z0-9]+([._-][a-z0-9]+)*)*$/;

/** The `file:` tarballs in the root manifest (`create --link` writes them as overrides). */
export function linkedTarballs(rootPackageJson: string): string[] {
  const found = new Set<string>();
  for (const m of rootPackageJson.matchAll(/"file:([^"]+\.tgz)"/g)) found.add(m[1]);
  return [...found].sort();
}

/**
 * Copies linked tarballs into `.deploy-vendor/` so they are inside the build context, and drops
 * ones the manifest no longer mentions. A project on published packages ends with an empty folder.
 */
async function vendorLinked(root: string): Promise<string[]> {
  const manifest = join(root, 'package.json');
  const wanted = existsSync(manifest) ? linkedTarballs(readFileSync(manifest, 'utf8')) : [];
  const dir = join(root, VENDOR_DIR);
  await mkdir(dir, { recursive: true });
  for (const path of wanted) {
    const abs = resolve(root, path);
    if (!existsSync(abs)) {
      throw new InputError(
        `${abs} is a linked package that no longer exists.`,
        'Create the project again with --link, or install the published packages.'
      );
    }
    await copyFile(abs, join(dir, basename(abs)));
  }
  // Tarballs are machine-specific build inputs, not source.
  const ignore = join(root, '.gitignore');
  if (
    wanted.length > 0 &&
    existsSync(ignore) &&
    !readFileSync(ignore, 'utf8').includes(VENDOR_DIR)
  ) {
    await appendFile(ignore, `${VENDOR_DIR}\n`);
  }
  const keep = new Set(wanted.map(p => basename(p)));
  for (const name of await readdir(dir)) if (!keep.has(name)) await rm(join(dir, name));
  return wanted.map(p => basename(p));
}

async function imageBytes(ref: string): Promise<number> {
  const r = await runChecked('docker', ['image', 'inspect', '--format', '{{.Size}}', ref], {
    cwd: process.cwd(),
    what: `docker image inspect ${ref}`,
  });
  return Number(r.output.trim());
}

export async function deployImages(options: DeployImagesOptions = {}): Promise<DeployImagesResult> {
  const say = options.onProgress ?? (() => undefined);
  const cwd = resolve(options.cwd ?? process.cwd());
  const root = findProjectRoot(cwd);
  if (!root) {
    throw new InputError(`No moro.stack.json found in ${cwd} or any folder above it.`);
  }
  const tag = options.tag ?? 'latest';
  if (!TAG.test(tag)) throw new InputError(`"${tag}" is not a valid image tag.`);
  const prefix = options.registry?.replace(/\/+$/, '');
  if (prefix !== undefined && !REGISTRY.test(prefix)) {
    throw new InputError(`"${options.registry}" is not a valid registry prefix.`);
  }
  // Decided before Docker is asked about: no Docker would not help a SQLite project.
  const project = await loadProject(root);
  if (project.stack.database === 'sqlite') {
    throw new InputError(
      `This project uses SQLite, so it cannot be deployed to Kubernetes: ${SQLITE_NO_KUBERNETES}.`,
      SQLITE_KUBERNETES_FIX
    );
  }
  if (!(await dockerAvailable())) {
    throw new InputError(
      'Docker is not available.',
      'Install Docker and start it, then try again.'
    );
  }
  for (const unit of ['api', 'web']) {
    if (!existsSync(join(root, 'apps', unit, 'Dockerfile'))) {
      throw new InputError(
        `apps/${unit}/Dockerfile is missing.`,
        'Projects made before the deploy output have none: copy it from a new project.'
      );
    }
  }

  // The migrate Job applies apps/api/drizzle; without a generated migration it can only fail.
  if (!existsSync(join(root, 'apps/api/drizzle/meta/_journal.json'))) {
    throw new InputError(
      'apps/api/drizzle holds no migration, so the migrate Job would fail.',
      'Run "morojs-stacks migrate" against a development database first, and commit the result.'
    );
  }

  const vendored = await vendorLinked(root);
  if (vendored.length > 0) say(`Using linked packages: ${vendored.join(', ')}`);

  const images: BuiltImage[] = [];
  const plan = [
    { unit: 'server' as const, dockerfile: 'apps/api/Dockerfile' },
    { unit: 'web' as const, dockerfile: 'apps/web/Dockerfile' },
  ];
  // One after the other: both builds install a workspace, and in parallel they compete for memory.
  for (const { unit, dockerfile } of plan) {
    const ref = `${prefix ? `${prefix}/` : ''}${project.stack.name}-${unit}:${tag}`;
    say(`Building ${ref}`);
    const started = Date.now();
    await runChecked(
      'docker',
      ['build', '--file', dockerfile, '--tag', ref, '--progress', 'plain', '.'],
      { cwd: root, onOutput: options.onOutput, what: `docker build ${ref}` }
    );
    let pushed = false;
    if (options.push) {
      say(`Pushing ${ref}`);
      await runChecked('docker', ['push', ref], {
        cwd: root,
        onOutput: options.onOutput,
        what: `docker push ${ref}`,
      });
      pushed = true;
    }
    images.push({ unit, ref, bytes: await imageBytes(ref), pushed, ms: Date.now() - started });
  }
  return { root, tag, images, vendored };
}

export function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(2)} GB` : `${mb.toFixed(0)} MB`;
}
