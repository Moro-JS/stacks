// Renders the base project template (templates/base) into a path -> content map; see docs/spec/cli.md.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROJECT_DIALECTS, type PackageManager, type ProjectDialect } from './types.js';

export interface BaseTemplateOptions {
  /** Project name; becomes the root package name. npm-safe and lower-case. */
  name: string;
  packageManager: PackageManager;
  database: ProjectDialect;
  /** Package name -> specifier, written to the root `pnpm.overrides` or `overrides`. */
  overrides?: Record<string, string>;
}

/** Workspace globs; the same for both package managers. */
export const WORKSPACE_GLOBS = ['apps/*', 'modules/*/*', 'packages/*'] as const;

// From src/cli (tsx) and dist/cli (built) alike, the template folder is two levels up.
const TEMPLATE_DIR = fileURLToPath(new URL('../../templates/base', import.meta.url));

const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export function assertProjectName(name: string): void {
  if (
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 214 ||
    !NAME_PATTERN.test(name)
  ) {
    throw new Error(
      `Invalid project name "${String(name)}": use lower-case letters, digits, "-", "_" or ".", starting with a letter or digit`
    );
  }
}

// Scripts that run the same script in every workspace that has it.
function runInWorkspaces(pm: PackageManager, script: string): string {
  return pm === 'pnpm'
    ? `pnpm -r --if-present run ${script}`
    : `npm run ${script} --workspaces --if-present`;
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}

// A Dockerfile has one variant per package manager. A line starting with "#pnpm " or "#npm "
// is kept, without the marker, for that package manager and dropped for the other.
function renderDockerfile(text: string, pm: PackageManager): string {
  return text
    .split('\n')
    .flatMap(line => {
      const m = /^#(pnpm|npm) (.*)$/.exec(line);
      if (!m) return [line];
      return m[1] === pm ? [m[2]] : [];
    })
    .join('\n');
}

function renderRootPackage(text: string, options: BaseTemplateOptions): string {
  const template = JSON.parse(text) as Record<string, unknown>;
  const { name, scripts, ...rest } = template;
  const pkg: Record<string, unknown> = { name, private: rest.private, type: rest.type };
  if (options.packageManager === 'npm') pkg.workspaces = [...WORKSPACE_GLOBS];
  pkg.scripts = scripts;
  const overrides = options.overrides;
  const devDependencies = { ...(rest.devDependencies as Record<string, string>) };
  // npm rejects an override that differs from a direct dependency's specifier, so the CLI entry
  // itself carries the override's value.
  if (options.packageManager === 'npm') {
    for (const [dep, spec] of Object.entries(overrides ?? {})) {
      if (dep in devDependencies) devDependencies[dep] = spec;
    }
  }
  pkg.devDependencies = devDependencies;
  if (overrides && Object.keys(overrides).length > 0) {
    if (options.packageManager === 'pnpm') pkg.pnpm = { overrides: { ...overrides } };
    else pkg.overrides = { ...overrides };
  }
  return `${JSON.stringify(pkg, null, 2)}\n`;
}

/** Project-relative path -> content. Pure and deterministic. */
export function renderBaseTemplate(options: BaseTemplateOptions): Record<string, string> {
  assertProjectName(options.name);
  if (options.packageManager !== 'pnpm' && options.packageManager !== 'npm') {
    throw new Error(`Unknown package manager "${String(options.packageManager)}"`);
  }
  if (!PROJECT_DIALECTS.includes(options.database)) {
    throw new Error(`Unknown database "${String(options.database)}"`);
  }
  const pm = options.packageManager;
  const files: Record<string, string> = {};

  for (const full of listFiles(TEMPLATE_DIR)) {
    const rel = relative(TEMPLATE_DIR, full).split(sep).join('/');
    let text = readFileSync(full, 'utf8')
      .replaceAll('{{name}}', options.name)
      .replace(/\{\{run:(\w+)\}\}/g, (_m, script: string) => runInWorkspaces(pm, script));
    if (rel === 'package.json') text = renderRootPackage(text, options);
    else if (rel.endsWith('/Dockerfile')) text = renderDockerfile(text, pm);
    else if (rel.endsWith('/package.json') && pm === 'npm')
      text = text.replaceAll('workspace:*', '*');
    files[rel] = text;
  }

  if (pm === 'pnpm') {
    files['pnpm-workspace.yaml'] =
      `packages:\n${WORKSPACE_GLOBS.map(g => `  - '${g}'`).join('\n')}\n`;
  }

  return Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
}
