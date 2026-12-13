// `doctor`: every check reports pass or fail, and a fix for each failure; see docs/spec/cli.md.
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { NotInProjectError } from './errors.js';
import { gen } from './gen/index.js';
import { replicaChecks } from './doctor-replicas.js';
import { readEnvFile } from './proc.js';
import { findProjectRoot, loadProject } from './project.js';
import { checkSelection } from './resolve.js';
import type { Project } from './types.js';

export interface DoctorOptions {
  cwd?: string;
  /** Adds the scale checks from docs/spec/deploy-units.md. */
  replicas?: boolean;
}

export interface DoctorCheck {
  id: string;
  title: string;
  ok: boolean;
  problems: string[];
  /** What to do about the problems; set only on failure. */
  fix?: string;
}

export interface DoctorResult {
  ok: boolean;
  checks: DoctorCheck[];
}

/** Libraries that must exist once per process: two copies of an auth or database library fail oddly. */
export const SINGLE_COPY_PACKAGES = ['better-auth', 'drizzle-orm', '@morojs/moro'] as const;

/** The real folder of `pkg` as node would find it from `from`, ignoring `exports`; null if absent. */
function locatePackage(from: string, pkg: string): string | null {
  let dir = resolve(from);
  for (;;) {
    const candidate = join(dir, 'node_modules', pkg);
    if (existsSync(join(candidate, 'package.json'))) return realpathSync(candidate);
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The folder holding a package's resolved dependencies (pnpm keeps them beside it). */
function siblingsDir(pkgPath: string): string {
  const parts = pkgPath.split(sep);
  const scoped = parts[parts.length - 2]?.startsWith('@');
  return parts.slice(0, parts.length - (scoped ? 2 : 1)).join(sep);
}

function versionAt(path: string): string {
  try {
    return JSON.parse(readFileSync(join(path, 'package.json'), 'utf8')).version as string;
  } catch {
    return '?';
  }
}

function resolvedSiblings(pkgPath: string): Map<string, string> {
  const out = new Map<string, string>();
  const dir = siblingsDir(pkgPath);
  const self = pkgPath.slice(dir.length + 1);
  const add = (name: string, path: string): void => {
    if (name !== self && existsSync(join(path, 'package.json'))) out.set(name, realpathSync(path));
  };
  try {
    for (const entry of readdirSync(dir)) {
      if (entry.startsWith('.')) continue;
      if (entry.startsWith('@')) {
        for (const inner of readdirSync(join(dir, entry)))
          add(`${entry}/${inner}`, join(dir, entry, inner));
      } else add(entry, join(dir, entry));
    }
  } catch {
    /* not a pnpm layout: nothing to compare */
  }
  return out;
}

/**
 * Why two installed copies of a package differ: the dependency (or peer) each resolves differently,
 * followed down the chain until the version or presence that differs is found.
 */
export function explainCopies(a: string, b: string, chain: string[] = [], depth = 0): string[] {
  const sa = resolvedSiblings(a);
  const sb = resolvedSiblings(b);
  const out: string[] = [];
  for (const name of [...new Set([...sa.keys(), ...sb.keys()])].sort()) {
    const ra = sa.get(name);
    const rb = sb.get(name);
    const here = [...chain, name].join(' > ');
    if (ra === rb) continue;
    if (!ra || !rb) {
      out.push(`${here}: only the ${ra ? 'first' : 'second'} copy has it`);
    } else if (versionAt(ra) !== versionAt(rb)) {
      out.push(`${here}: ${versionAt(ra)} in the first copy, ${versionAt(rb)} in the second`);
    } else {
      const deeper = depth < 6 ? explainCopies(ra, rb, [...chain, name], depth + 1) : [];
      out.push(...(deeper.length > 0 ? deeper : [`${here}: resolved to different instances`]));
    }
  }
  return out;
}

function singleCopy(project: Project): DoctorCheck {
  const places = [
    join(project.root, 'apps/api'),
    ...project.modules.map(m => join(m.dir, 'server')).filter(existsSync),
  ];
  const problems: string[] = [];
  for (const pkg of SINGLE_COPY_PACKAGES) {
    const found = new Map<string, string[]>();
    for (const place of places) {
      const at = locatePackage(place, pkg);
      if (at) found.set(at, [...(found.get(at) ?? []), place.slice(project.root.length + 1)]);
    }
    if (found.size > 1) {
      const copies = [...found];
      const why = explainCopies(copies[0][0], copies[1][0]);
      problems.push(
        `${pkg} resolves to ${found.size} copies:\n${copies
          .map(([at, from]) => `      ${at} (from ${from.join(', ')})`)
          .join('\n')}` +
          (why.length > 0
            ? `\n      the copies differ in what they resolve (first copy vs second):\n${why.map(w => `        - ${w}`).join('\n')}`
            : '')
      );
    }
  }
  return {
    id: 'single-copy',
    title: 'better-auth, drizzle-orm and @morojs/moro are each installed once',
    ok: problems.length === 0,
    problems,
    fix:
      problems.length > 0
        ? 'Remove the conflicting root-level dependency (the root package.json should declare only @morojs/stacks), align the version ranges, then reinstall.'
        : undefined,
  };
}

function selectionChecks(project: Project): DoctorCheck[] {
  const { problems } = checkSelection(
    project.modules.map(m => m.manifest),
    project.stack.database
  );
  const kit = problems.filter(p => /needs @morojs\/stacks|invalid "stacks" range/.test(p));
  const dialect = problems.filter(p =>
    /supports .*, not |does not declare which databases/.test(p)
  );
  const capabilities = problems.filter(p => !kit.includes(p) && !dialect.includes(p));
  const make = (id: string, title: string, list: string[], fix: string): DoctorCheck => ({
    id,
    title,
    ok: list.length === 0,
    problems: list,
    fix: list.length > 0 ? fix : undefined,
  });
  return [
    make(
      'capabilities',
      'Every required capability has exactly one provider',
      capabilities,
      'Install a provider for the missing capability ("morojs-stacks add <module>"), or remove one of two providers of the same capability.'
    ),
    make(
      'dialect',
      `Every module supports ${project.stack.database}`,
      dialect,
      'Remove the module, or create the project with a database it supports.'
    ),
    make(
      'kit-version',
      'Every module accepts this version of the kit',
      kit,
      'Install a version of the module that supports this kit, or update @morojs/stacks.'
    ),
  ];
}

function lockfileCheck(project: Project): DoctorCheck {
  const problems: string[] = [];
  for (const m of project.modules) {
    if (!m.locked) problems.push(`modules/${m.name} is not recorded in moro.lock.json`);
  }
  const folders = new Set(project.modules.map(m => m.name));
  for (const name of Object.keys(project.lock.modules)) {
    if (!folders.has(name))
      problems.push(`moro.lock.json records "${name}", but modules/${name} is missing`);
  }
  for (const name of project.stack.modules) {
    if (!folders.has(name))
      problems.push(`moro.stack.json lists "${name}", but modules/${name} is missing`);
  }
  return {
    id: 'lockfile',
    title: 'Module folders match moro.lock.json',
    ok: problems.length === 0,
    problems,
    fix: problems.length
      ? 'Reinstall the module ("morojs-stacks add <module> --force"), or remove the stale folder or entry.'
      : undefined,
  };
}

async function generatedCheck(project: Project): Promise<DoctorCheck> {
  let problems: string[];
  try {
    const drift = await gen(project, { check: true });
    problems = [
      ...drift.written.map(p => `${p} is out of date`),
      ...drift.deleted.map(p => `${p} is left over and would be deleted`),
    ];
  } catch (err) {
    problems = [`gen could not run: ${(err as Error).message}`];
  }
  return {
    id: 'generated',
    title: 'Derived files are up to date',
    ok: problems.length === 0,
    problems,
    fix: problems.length ? 'Run "morojs-stacks gen".' : undefined,
  };
}

function envCheck(project: Project): DoctorCheck {
  const env = readEnvFile(project.root);
  const problems: string[] = [];
  if (!env) problems.push('there is no .env in the project');
  for (const m of project.modules) {
    for (const [key, entry] of Object.entries(m.manifest.env)) {
      if (!entry.required) continue;
      const value = env?.[key] ?? process.env[key];
      if (value === undefined || value === '') {
        problems.push(`${key} is required by "${m.name}" and is not set`);
      }
    }
  }
  return {
    id: 'env',
    title: 'Required environment keys are set',
    ok: problems.length === 0,
    problems,
    fix: problems.length ? 'Set the keys in .env (.env.example shows each one).' : undefined,
  };
}

export async function doctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const from = options.cwd ?? process.cwd();
  const root = findProjectRoot(from);
  if (!root) throw new NotInProjectError(from);
  const project = await loadProject(root);
  const checks = [
    ...selectionChecks(project),
    lockfileCheck(project),
    await generatedCheck(project),
    envCheck(project),
    singleCopy(project),
    ...(options.replicas ? await replicaChecks(project) : []),
  ];
  return { ok: checks.every(c => c.ok), checks };
}
