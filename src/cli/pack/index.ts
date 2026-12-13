// `pack`: the gate a module passes before it is published (docs/spec/cli.md). It runs every check
// and reports all of them, then, when everything passed and `out` was given, adds the version to
// a registry folder. It returns a result and never prints or exits.
import { existsSync } from 'node:fs';
import { cp, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import semver from 'semver';
import type { Manifest } from '../../kit/manifest.js';
import { InputError } from '../errors.js';
import { BUNDLED_REGISTRY, resolveRegistry } from '../registries.js';
import { buildRegistry } from '../registry/build.js';
import { fetchRegistryIndex, fetchRegistryPayload, readModuleFolder } from '../registry/source.js';
import type { ModulePayload, ProjectDialect } from '../types.js';
import { PROJECT_DIALECTS } from '../types.js';
import { checkFiles, checkManifest, checkSources, type StaticCheck } from './checks.js';
import { compareContracts, loadContract, writePayloadFiles } from './compat.js';
import { makeScratch, removeScratch, runInProject } from './run.js';
import type { CheckStatus, Finding, PackCheck, PackOptions, PackResult } from './types.js';

export type { PackCheck, PackOptions, PackResult, PackStep, Finding } from './types.js';

const isUrl = (s: string): boolean => /^https?:\/\//i.test(s);
const location = (value: string, cwd: string): string =>
  value === BUNDLED_REGISTRY || isUrl(value) ? value : resolve(cwd, value);

function fromStatic(id: string, title: string, s: StaticCheck, ms: number): PackCheck {
  return {
    id,
    title,
    status: s.findings.length === 0 ? 'pass' : 'fail',
    findings: s.findings,
    notes: s.notes,
    ms,
  };
}

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t0 = Date.now();
  const value = await fn();
  return [value, Date.now() - t0];
}

/** Published versions of `name` in a registry, newest last; none when the registry has no index. */
async function published(registry: string, name: string): Promise<string[]> {
  let index;
  try {
    index = await fetchRegistryIndex(registry);
  } catch (err) {
    if (isUrl(registry)) throw err;
    return [];
  }
  return (index.modules.find(m => m.name === name)?.versions ?? []).sort(semver.compare);
}

export async function pack(options: PackOptions): Promise<PackResult> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const dir = resolve(cwd, options.dir);
  const env = options.env ?? process.env;
  if (!existsSync(dir)) throw new InputError(`${dir} does not exist.`);
  const checks: PackCheck[] = [];
  const result: PackResult = { ok: false, dir, checks, skippedRun: options.skipRun === true };

  // 1. manifest
  const [manifestOutcome, manifestMs] = await timed(() => checkManifest(dir));
  checks.push(fromStatic('manifest', 'Manifest and tables', manifestOutcome, manifestMs));
  const manifest: Manifest | undefined = manifestOutcome.manifest;
  if (manifest) {
    result.module = manifest.name;
    result.version = manifest.version;
  }

  // 2. files
  {
    const [files, ms] = await timed(() => checkFiles(dir, manifest));
    checks.push(fromStatic('files', 'Files', files, ms));
  }

  // 3 and 4. imports and env
  if (manifest) {
    const [both, ms] = await timed(() => checkSources(dir, manifest));
    checks.push(fromStatic('imports', 'Import boundaries and dependencies', both.imports, ms));
    checks.push(fromStatic('env', 'Configuration through ctx.env', both.env, 0));
  } else {
    for (const [id, title] of [
      ['imports', 'Import boundaries and dependencies'],
      ['env', 'Configuration through ctx.env'],
    ])
      checks.push({
        id,
        title,
        status: 'skipped',
        findings: [],
        notes: ['not checked: the manifest is invalid'],
        ms: 0,
      });
  }

  // 6. version and contract compatibility against the target registry
  if (manifest) {
    const targetValue = options.out ?? options.registry;
    const target =
      targetValue && targetValue !== BUNDLED_REGISTRY
        ? location(targetValue, cwd)
        : targetValue
          ? await resolveRegistry(targetValue)
          : undefined;
    const t0 = Date.now();
    const version: PackCheck = {
      id: 'version',
      title: 'Version against the registry',
      status: 'pass',
      findings: [],
      notes: [],
      ms: 0,
    };
    const compat: PackCheck = {
      id: 'compat',
      title: 'Contract compatibility',
      status: 'pass',
      findings: [],
      notes: [],
      ms: 0,
    };
    if (!target) {
      version.status = compat.status = 'skipped';
      version.notes.push('no registry given (--out or --registry): nothing to compare with');
    } else {
      const versions = await published(target, manifest.name);
      let previous: ModulePayload | undefined;
      if (versions.length === 0) {
        version.notes.push(`${manifest.name} is not published in that registry yet`);
        compat.status = 'skipped';
        compat.notes.push('no earlier version to compare with');
      } else {
        const latest = versions[versions.length - 1];
        const mine = await readModuleFolder(dir);
        if (versions.includes(manifest.version)) {
          const there = await fetchRegistryPayload(target, manifest.name, manifest.version);
          if (there.integrity !== mine.integrity) {
            version.findings.push({
              file: 'module.json',
              message: `${manifest.version} is already published with different content; published versions never change, so bump "version"`,
            });
          } else
            version.notes.push(`${manifest.version} is already published with identical content`);
        } else if (!semver.gt(manifest.version, latest)) {
          version.findings.push({
            file: 'module.json',
            message: `version ${manifest.version} is not greater than the latest published version ${latest}`,
          });
        }
        if (semver.gt(manifest.version, latest) || versions.includes(manifest.version)) {
          const prior = versions.includes(manifest.version)
            ? versions.filter(v => semver.lt(v, manifest.version)).pop()
            : latest;
          if (prior) previous = await fetchRegistryPayload(target, manifest.name, prior);
        }
        if (previous) {
          const scratch = await makeScratch('pack-compat', options.scratchDir);
          try {
            await writePayloadFiles(
              join(scratch, 'old'),
              previous.files.filter(f => f.path.startsWith('contract/'))
            );
            const [before, after] = [
              await loadContract(join(scratch, 'old'), scratch),
              await loadContract(dir, scratch),
            ];
            const major = semver.major(manifest.version) > semver.major(previous.manifest.version);
            if (!before && !after) {
              compat.status = 'skipped';
              compat.notes.push('the module has no contract');
            } else {
              const broken = compareContracts(
                before ?? { routes: {}, events: {} },
                after ?? { routes: {}, events: {} }
              );
              if (broken.length === 0) {
                compat.notes.push(`compatible with ${previous.manifest.version}`);
              } else if (major) {
                compat.notes.push(
                  `breaking changes since ${previous.manifest.version}, allowed by the major version bump:`,
                  ...broken.map(b => `  ${b}`)
                );
              } else {
                for (const message of broken) {
                  compat.findings.push({
                    file: 'contract/index.ts',
                    message: `${message} (needs a major version bump from ${previous.manifest.version})`,
                  });
                }
              }
            }
          } catch (err) {
            compat.findings.push({
              file: 'contract/index.ts',
              message: `could not compare the contracts: ${(err as Error).message}`,
            });
          } finally {
            await removeScratch(scratch);
          }
        } else if (compat.status === 'pass') {
          compat.status = 'skipped';
          compat.notes.push('no earlier version to compare with');
        }
      }
    }
    for (const c of [version, compat]) {
      if (c.findings.length > 0) c.status = 'fail';
      c.ms = Date.now() - t0;
      checks.push(c);
    }
  }

  // 5. run in a real project
  if (options.skipRun) {
    checks.push({
      id: 'run',
      title: 'Run in a real project',
      status: 'skipped',
      findings: [],
      notes: ['skipped with --skip-run: nothing was installed, booted or tested'],
      ms: 0,
    });
  } else if (manifest) {
    const supported = (manifest.databases ?? PROJECT_DIALECTS) as readonly ProjectDialect[];
    const requested = (options.dialects ?? [...supported]) as string[];
    const registry = options.registry ? location(options.registry, cwd) : BUNDLED_REGISTRY;
    const urls: Record<string, [string, string] | undefined> = {
      postgres: ['PACK_POSTGRES_URL', 'PACK_POSTGRES_TEST_URL'],
      mysql: ['PACK_MYSQL_URL', 'PACK_MYSQL_TEST_URL'],
    };
    for (const dialect of requested) {
      const id = `run:${dialect}`;
      const title = `Run on ${dialect}`;
      if (!PROJECT_DIALECTS.includes(dialect as ProjectDialect)) {
        checks.push({
          id,
          title,
          status: 'fail',
          findings: [{ message: `"${dialect}" is not a dialect (postgres, mysql or sqlite)` }],
          notes: [],
          ms: 0,
        });
        continue;
      }
      if (!supported.includes(dialect as ProjectDialect)) {
        checks.push({
          id,
          title,
          status: 'fail',
          findings: [{ file: 'module.json', message: `"databases" does not list ${dialect}` }],
          notes: [],
          ms: 0,
        });
        continue;
      }
      const keys = urls[dialect];
      const databaseUrl = keys ? env[keys[0]] : undefined;
      if (keys && !databaseUrl) {
        const missing: CheckStatus = options.requireAllDialects ? 'fail' : 'not-run';
        checks.push({
          id,
          title,
          status: missing,
          findings:
            missing === 'fail'
              ? [{ message: `${keys[0]} is not set, so the run could not happen` }]
              : [],
          notes: [`not run: set ${keys[0]} (and ${keys[1]}) to a throwaway ${dialect} database`],
          ms: 0,
        });
        continue;
      }
      const t0 = Date.now();
      const steps = await runInProject({
        dir,
        manifest,
        dialect: dialect as ProjectDialect,
        registry,
        options,
        databaseUrl,
        testDatabaseUrl: keys ? env[keys[1]] : undefined,
      });
      const failedSteps = steps.filter(s => s.status === 'fail');
      checks.push({
        id,
        title,
        status: failedSteps.length > 0 ? 'fail' : 'pass',
        findings: failedSteps.map<Finding>(s => ({
          message: `${s.name}: ${s.detail ?? 'failed'}`,
        })),
        notes: [],
        steps,
        ms: Date.now() - t0,
      });
    }
  }

  result.ok = checks.every(
    c => c.status === 'pass' || c.status === 'skipped' || c.status === 'not-run'
  );

  // Publish
  if (result.ok && options.out && manifest) {
    const out = location(options.out, cwd);
    if (isUrl(out)) throw new InputError('--out must be a folder.');
    const from = await makeScratch('pack-publish', options.scratchDir);
    try {
      const payload = await readModuleFolder(dir);
      const group = manifest.kind === 'provider' ? 'providers' : 'modules';
      await writePayloadFiles(join(from, group, manifest.name), payload.files);
      // The registry's index lists its stacks, and building from this folder alone would drop them.
      if (existsSync(join(out, 'stacks')))
        await cp(join(out, 'stacks'), join(from, 'stacks'), { recursive: true });
      await mkdir(out, { recursive: true });
      await buildRegistry({ from, out });
      result.published = { registry: out, version: manifest.version };
    } finally {
      await removeScratch(from);
    }
  }
  return result;
}
