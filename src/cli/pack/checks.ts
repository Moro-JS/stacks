// The static checks of `pack`: manifest, files, import boundaries and env reads.
import { builtinModules } from 'node:module';
import { existsSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join, posix, relative, sep } from 'node:path';
import semver from 'semver';
import { HOST_ENV_KEYS, KIT_ENV_KEYS } from '../../kit/env-keys.js';
import { normalizeWebRoutes, parseManifest, type Manifest } from '../../kit/manifest.js';
import { validateModuleTables } from '../../kit/tables/index.js';
import { canonicalJson } from '../hash.js';
import { genModulePackages, implicitPackageNames, loadTablesFile } from '../gen/index.js';
import { listModuleFiles } from '../registry/source.js';
import { kitVersion } from '../resolve.js';
import type { InstalledModule, Project } from '../types.js';
import { packageOf, scanSource } from './scan.js';
import { isSpdxExpression } from './spdx.js';
import type { Finding } from './types.js';

export interface StaticCheck {
  findings: Finding[];
  notes: string[];
}
const empty = (): StaticCheck => ({ findings: [], notes: [] });

const MAX_FILE_BYTES = 256 * 1024;
const PARTS = ['contract', 'server', 'web'] as const;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/;

function lineOfKey(text: string, key: string): number | undefined {
  const at = text.split('\n').findIndex(l => l.includes(`"${key}"`));
  return at >= 0 ? at + 1 : undefined;
}

export interface ManifestOutcome extends StaticCheck {
  manifest?: Manifest;
}

/** Check 1: the manifest, its publishing requirements, the files it names, and the tables. */
export async function checkManifest(dir: string): Promise<ManifestOutcome> {
  const out: ManifestOutcome = empty();
  const file = 'module.json';
  let text: string;
  try {
    text = await readFile(join(dir, file), 'utf8');
  } catch {
    out.findings.push({ file, message: 'module.json is missing' });
    return out;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    out.findings.push({ file, message: `not valid JSON: ${(err as Error).message}` });
    return out;
  }
  let manifest: Manifest;
  try {
    // Authoring: an unknown key is a typo, so it is an error here and nowhere else.
    manifest = parseManifest(raw, { strict: true });
  } catch (err) {
    for (const l of (err as Error).message.split('\n').slice(1)) {
      const m = /^\s*- ([^:]+): (.*)$/.exec(l);
      const key = m?.[1].split('.')[0];
      out.findings.push({
        file,
        line: key ? lineOfKey(text, key) : undefined,
        message: m ? `${m[1]}: ${m[2]}` : l.trim(),
      });
    }
    return out;
  }
  out.manifest = manifest;
  const at = (key: string): Finding => ({ file, line: lineOfKey(text, key), message: '' });
  const fail = (key: string, message: string): void =>
    void out.findings.push({ ...at(key), message });

  if (manifest.description.trim() === '')
    fail('description', 'a published module needs a description');
  else if (/[\r\n]/.test(manifest.description.trim()) || manifest.description.length > 120) {
    fail('description', 'the description must be one line of at most 120 characters');
  }
  if (manifest.title === undefined || manifest.title.trim() === '') {
    fail(
      'title',
      'a published module needs a title: a plain-language name of at most 40 characters'
    );
  }
  if (manifest.publisher.trim() === '') fail('publisher', 'a published module needs a publisher');
  if (!isSpdxExpression(manifest.license)) {
    fail(
      'license',
      `"${manifest.license}" is not an SPDX license identifier (for example MIT or Apache-2.0)`
    );
  }
  if (semver.validRange(manifest.stacks) === null) {
    fail('stacks', `"${manifest.stacks}" is not a valid semver range`);
  } else if (!semver.satisfies(kitVersion(), manifest.stacks, { includePrerelease: true })) {
    fail('stacks', `"${manifest.stacks}" does not include the current kit version ${kitVersion()}`);
  }

  const tablesRel = manifest.server.tables;
  const conventional = existsSync(join(dir, 'server/tables.ts'));
  if (tablesRel === undefined && conventional) {
    fail('server', 'server/tables.ts exists but the manifest does not declare "server.tables"');
  }
  if ((tablesRel !== undefined || conventional) && !manifest.databases?.length) {
    fail(
      'databases',
      'the module has tables, so "databases" must list the dialects it is tested on'
    );
  }

  const mentioned: [string, string, string][] = [];
  if (manifest.server.entry) mentioned.push(['server.entry', manifest.server.entry, 'server']);
  if (tablesRel) mentioned.push(['server.tables', tablesRel, 'server']);
  for (const [target, def] of Object.entries(manifest.web ?? {})) {
    if (def.register) mentioned.push([`web.${target}.register`, def.register, 'web']);
  }
  for (const r of normalizeWebRoutes(manifest))
    mentioned.push([`web route ${r.path}`, r.page, 'web']);
  for (const [what, rel] of mentioned) {
    if (!existsSync(join(dir, rel))) {
      out.findings.push({ file, message: `${what} names "${rel}", which does not exist` });
    }
  }

  if (tablesRel && existsSync(join(dir, tablesRel))) {
    try {
      const tables = await loadTablesFile(manifest.name, join(dir, tablesRel));
      validateModuleTables([tables]);
    } catch (err) {
      out.findings.push({ file: tablesRel, message: (err as Error).message });
    }
  }
  return out;
}

// ---- files ----------------------------------------------------------------------------------

const BUILD_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.next',
  'coverage',
  '.turbo',
  '.cache',
]);
const LOCKFILES = new Set([
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
]);

const SECRET_PATTERNS: [string, RegExp][] = [
  ['a private key block', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ['an AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['a GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ['a Slack token', /\bxox[baprs]-[A-Za-z0-9-]{10,}/],
  ['a live Stripe key', /\b[sr]k_live_[0-9A-Za-z]{16,}/],
  ['a Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['an npm token', /\bnpm_[A-Za-z0-9]{36}\b/],
  ['a SendGrid key', /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}\b/],
  ['an Anthropic or OpenAI key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/],
];

/** What `gen` would write for this module's part packages (compared by identity, not by ranges). */
function generatedShapes(dir: string, manifest: Manifest): Map<string, Set<string>> {
  const shapes = new Map<string, Set<string>>();
  const mod: InstalledModule = { name: manifest.name, dir, manifest };
  for (const packageManager of ['pnpm', 'npm'] as const) {
    const project = {
      root: join(dir, '.no-project'),
      stack: { packageManager },
      lock: { lockfileVersion: 1, modules: {} },
      modules: [mod],
    } as unknown as Project;
    let files: Record<string, string>;
    try {
      files = genModulePackages(project);
    } catch {
      continue;
    }
    for (const [path, content] of Object.entries(files)) {
      const rel = path.split('/').slice(2).join('/');
      const set = shapes.get(rel) ?? new Set<string>();
      set.add(shape(content));
      shapes.set(rel, set);
    }
  }
  return shapes;
}

/** What identifies a generated part package: its name, privacy, type and exports. */
function shape(content: string): string {
  const pkg = JSON.parse(content) as Record<string, unknown>;
  return canonicalJson({
    name: pkg.name,
    private: pkg.private,
    type: pkg.type,
    exports: pkg.exports,
  });
}

/** Check 2: text only, nothing generated or built, size limit, no secrets. */
export async function checkFiles(dir: string, manifest?: Manifest): Promise<StaticCheck> {
  const out = empty();
  const generated = manifest ? generatedShapes(dir, manifest) : new Map<string, Set<string>>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      const rel = relative(dir, full).split(sep).join('/');
      if (entry.isDirectory()) {
        if (BUILD_DIRS.has(entry.name)) {
          out.findings.push({
            file: rel,
            message: `${entry.name === 'node_modules' ? 'dependencies' : 'build output'} folder (it is not published; remove it)`,
          });
        } else if (!entry.name.startsWith('.')) await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (entry.name === '.DS_Store') continue;
      if (LOCKFILES.has(entry.name)) {
        out.findings.push({ file: rel, message: 'lockfiles do not belong in a module' });
        continue;
      }
      if (entry.name === '.env' || entry.name.startsWith('.env.')) {
        out.findings.push({ file: rel, message: 'env files do not belong in a module' });
        continue;
      }
      if (entry.name.endsWith('.tsbuildinfo')) {
        out.findings.push({ file: rel, message: 'build output (it is not published; remove it)' });
        continue;
      }
      if (PARTS.some(p => rel === `${p}/package.json`)) {
        let ok = false;
        try {
          ok = generated.get(rel)?.has(shape(await readFile(full, 'utf8'))) === true;
        } catch {
          ok = false;
        }
        if (!ok) {
          out.findings.push({
            file: rel,
            message:
              'hand-written package.json: the part packages are generated from the manifest by "gen"',
          });
        }
        continue;
      }
      const size = (await stat(full)).size;
      if (size > MAX_FILE_BYTES) {
        out.findings.push({
          file: rel,
          message: `${(size / 1024).toFixed(0)} KB is over the 256 KB limit`,
        });
        continue;
      }
      const bytes = await readFile(full);
      let content: string;
      try {
        if (bytes.includes(0)) throw new Error('binary');
        content = decoder.decode(bytes);
      } catch {
        out.findings.push({
          file: rel,
          message: 'not a UTF-8 text file; modules carry text files only',
        });
        continue;
      }
      for (const [what, re] of SECRET_PATTERNS) {
        // The file is named; the value never is.
        if (re.test(content))
          out.findings.push({ file: rel, message: `looks like it contains ${what}` });
      }
    }
  };
  await walk(dir);
  return out;
}

// ---- imports --------------------------------------------------------------------------------

const BUILTINS = new Set(builtinModules.flatMap(m => [m, `node:${m}`]));
const isBuiltin = (spec: string): boolean =>
  spec.startsWith('node:') || BUILTINS.has(spec) || BUILTINS.has(packageOf(spec));

const FORBIDDEN_IN_WEB: [RegExp, string][] = [
  [/^@modules\/[^/]+-server(?:\/|$)/, 'a server package'],
  [/^@stack\/db(?:\/|$)/, '@stack/db'],
  [/^drizzle-orm(?:\/|$)/, 'drizzle-orm'],
  [/^@morojs\/moro(?:\/|$)/, '@morojs/moro'],
  [/^@morojs\/stacks\/kit(?:\/|$)/, 'the server kit'],
];
const FORBIDDEN_IN_SERVER: [RegExp, string][] = [
  [/^react(?:-dom)?(?:\/|$)/, 'react'],
  [/^next(?:\/|$)/, 'next'],
  [
    /^drizzle-orm\/(?:pg|mysql|sqlite)-core(?:\/|$)/,
    'a dialect-specific Drizzle builder (use @stack/db)',
  ],
];

export function envKeysAllowed(manifest: Manifest): Set<string> {
  return new Set([
    ...Object.keys(manifest.env),
    ...Object.keys(KIT_ENV_KEYS),
    ...Object.keys(HOST_ENV_KEYS),
    'NODE_ENV',
    'DATABASE_URL',
  ]);
}

const isTestPath = (rel: string): boolean =>
  /(^|\/)tests?\//.test(rel) || /\.test\.[cm]?[jt]sx?$/.test(rel);

/** Checks 3 and 4: import boundaries, declared dependencies, and `process.env` reads. */
export async function checkSources(
  dir: string,
  manifest: Manifest
): Promise<{ imports: StaticCheck; env: StaticCheck }> {
  const imports = empty();
  const env = empty();
  const name = manifest.name;
  const files = (await listModuleFiles(dir)).filter(f => SOURCE_FILE.test(f));
  const hasContract = existsSync(join(dir, 'contract'));
  const mayUseOtherContracts = manifest.requires.length + manifest.optional.length > 0;
  const noted = new Set<string>();
  const allowedEnv = envKeysAllowed(manifest);

  for (const rel of files) {
    const part = rel.split('/')[0] as (typeof PARTS)[number];
    if (!PARTS.includes(part)) continue;
    const test = isTestPath(rel);
    const text = await readFile(join(dir, rel), 'utf8');
    const { imports: refs, envReads } = scanSource(text);
    const declared = new Set([
      ...Object.keys(manifest.dependencies?.[part] ?? {}),
      ...implicitPackageNames(part, name, hasContract),
    ]);
    const bad = (line: number, message: string): void =>
      void imports.findings.push({ file: rel, line, message });

    for (const { specifier, line } of refs) {
      if (specifier.startsWith('.')) {
        const target = posix.normalize(posix.join(posix.dirname(rel), specifier));
        if (target.startsWith('..')) {
          const msg = `imports "${specifier}", which is outside the module folder`;
          if (test) imports.notes.push(`${rel}:${line} ${msg} (tests only)`);
          else bad(line, msg);
          continue;
        }
        const targetPart = target.split('/')[0];
        if (part === 'contract' && targetPart !== 'contract') {
          bad(line, `contract/ may only import files inside contract/, not "${specifier}"`);
        } else if (part === 'web' && targetPart === 'server') {
          bad(line, `web/ must not import the module's own server/ ("${specifier}")`);
        } else if (part === 'server' && targetPart === 'web') {
          bad(line, `server/ must not import the module's own web/ ("${specifier}")`);
        }
        continue;
      }
      if (/^\w+:/.test(specifier) && !specifier.startsWith('node:')) continue; // data: and similar
      const pkg = packageOf(specifier);

      if (part === 'contract') {
        const ok = pkg === 'zod' || pkg === '@morojs/client';
        if (!ok)
          bad(
            line,
            `contract/ may only import relative files, zod and @morojs/client, not "${specifier}"`
          );
        continue;
      }
      if (part === 'web' && !test && isBuiltin(specifier)) {
        bad(line, `web/ must not import Node built-ins ("${specifier}")`);
        continue;
      }
      if (isBuiltin(specifier)) continue;
      const rules = part === 'web' ? FORBIDDEN_IN_WEB : FORBIDDEN_IN_SERVER;
      const hit = rules.find(([re]) => re.test(specifier));
      if (hit) {
        bad(line, `${part}/ must not import ${hit[1]} ("${specifier}")`);
        continue;
      }
      const mod = /^@modules\/(.+)-(contract|server|web)$/.exec(pkg);
      if (mod) {
        const [, other, kind] = mod;
        if (other === name) {
          if (part === 'server' && kind === 'web')
            bad(line, `server/ must not import the module's own web package ("${specifier}")`);
          else if (part === 'web' && kind === 'server')
            bad(line, `web/ must not import the module's own server package ("${specifier}")`);
          else if (kind === 'contract' && !hasContract)
            bad(line, `"${specifier}" is imported but the module has no contract/`);
        } else if (kind !== 'contract') {
          bad(line, `must not import another module's ${kind} package ("${specifier}")`);
        } else if (!mayUseOtherContracts) {
          bad(
            line,
            `imports ${pkg}, but the manifest lists no capability in "requires" or "optional"`
          );
        } else if (!noted.has(pkg)) {
          noted.add(pkg);
          imports.notes.push(
            `imports ${pkg} (${rel}:${line}); which module provides the capability is not known statically`
          );
        }
        continue;
      }
      if (!declared.has(pkg)) {
        bad(
          line,
          `imports "${pkg}", which dependencies.${part} does not declare and gen does not add`
        );
      }
    }

    if (part === 'server' && !test) {
      for (const read of envReads) {
        if (read.key === undefined) {
          env.findings.push({
            file: rel,
            line: read.line,
            message:
              'reads process.env as a whole or by a computed key; read configuration through ctx.env',
          });
        } else if (!allowedEnv.has(read.key)) {
          env.findings.push({
            file: rel,
            line: read.line,
            message: `process.env.${read.key} is read directly and is not declared in the manifest; declare it in "env" and read ctx.env.${read.key}`,
          });
        }
      }
    }
  }
  return { imports, env };
}
