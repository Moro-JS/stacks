// The command line: parse, prompt when needed, call the command, print, choose the exit code.
// Everything here may print and set exit codes; the command functions never do.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { COMMANDS, DEFAULT_PROGRAM, helpText, parseArgs, type ParsedArgs } from './args.js';
import { add, diff, genCommand, list, registryBuild, remove, status } from './commands.js';
import { createProject } from './create.js';
import { deployImages, formatBytes } from './deploy.js';
import { dev, type DevUnit } from './dev.js';
import { doctor } from './doctor.js';
import { CliError, UsageError } from './errors.js';
import { InstallError } from './install.js';
import { migrate } from './migrate.js';
import { testModules } from './test.js';
import { buildApi } from './build.js';
import { listUpdates, update } from './update.js';
import { pack } from './pack/index.js';
import { askCreate, createPrompter } from './prompts.js';
import { detectPackageManager } from './proc.js';
import { fetchRegistryIndex } from './registry/source.js';
import { DEFAULT_REGISTRY, type PackageManager, type ProjectDialect } from './types.js';
import { disposeBundledRegistry, resolveRegistry, storableRegistry } from './registries.js';
import {
  makeStyle,
  reportAdd,
  reportCreate,
  reportDoctor,
  reportGen,
  reportList,
  reportMigrate,
  reportPack,
  reportUpdate,
  reportUpdateList,
  reportRemove,
  reportStatus,
  type Style,
} from './report.js';

export interface CliIo {
  stdout: { write(s: string): unknown; isTTY?: boolean };
  stderr: { write(s: string): unknown };
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** True when questions can be asked. */
  interactive: boolean;
  /** Aborted by SIGINT/SIGTERM while `dev` runs. */
  // eslint-disable-next-line no-undef
  signal?: AbortSignal;
  /** Name printed in usage lines and hints, for when another CLI forwards here. Default `morojs-stacks`. */
  programName?: string;
}

function packageVersion(): string {
  return JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    .version as string;
}

const csv = (v: string | boolean | undefined): string[] | undefined =>
  typeof v === 'string'
    ? v
        .split(',')
        .map(s => s.trim())
        .filter(Boolean)
    : undefined;
const str = (v: string | boolean | undefined): string | undefined =>
  typeof v === 'string' ? v : undefined;

const UNIT_COLORS: Record<DevUnit, number> = { api: 36, worker: 35, web: 33, dev: 90 };

async function runCreate(args: ParsedArgs, io: CliIo, s: Style): Promise<number> {
  const program = io.programName ?? DEFAULT_PROGRAM;
  const f = args.flags;
  let database = str(f.database) as ProjectDialect | undefined;
  let stack = str(f.stack);
  let pm = str(f.pm) as PackageManager | undefined;
  const name = args.positionals[0];
  if (!name)
    throw new UsageError(
      'A project name is required.',
      `Usage: ${program} ${COMMANDS.create.usage}`
    );
  // Without a terminal nobody can be asked, so say so now rather than inside createProject.
  if (!database && !io.interactive)
    throw new UsageError(
      '--database is required: pass --database postgres, mysql or sqlite.',
      `Usage: ${program} ${COMMANDS.create.usage}`
    );
  const missing = !database || (!pm && !f.modules && !stack);
  if (io.interactive && missing) {
    const registry = storableRegistry(str(f.registry) ?? DEFAULT_REGISTRY, io.cwd);
    let stacks: string[] = [];
    if (!stack && !f.modules) {
      try {
        stacks = (await fetchRegistryIndex(await resolveRegistry(registry))).stacks.map(
          x => x.name
        );
      } catch {
        stacks = [];
      }
    }
    const prompter = createPrompter();
    try {
      const answers = await askCreate(
        prompter,
        { database, stack, packageManager: pm },
        stacks,
        detectPackageManager(io.env)
      );
      ({ database, stack, packageManager: pm } = answers);
    } finally {
      prompter.close();
    }
  }
  const result = await createProject({
    name,
    database,
    stack,
    modules: csv(f.modules),
    packageManager: pm,
    programName: program,
    registry: str(f.registry),
    install: !f['no-install'],
    link: f.link === true,
    linkMoro: str(f['link-moro']),
    linkClient: str(f['link-client']),
    cwd: io.cwd,
    env: io.env,
    onProgress: m => io.stdout.write(`${s.dim(m)}\n`),
  });
  io.stdout.write(`${reportCreate(result, s).join('\n')}\n`);
  return 0;
}

async function dispatch(args: ParsedArgs, io: CliIo, s: Style): Promise<number> {
  const f = args.flags;
  const cwd = io.cwd;
  const out = (lines: string[]): void => void io.stdout.write(`${lines.join('\n')}\n`);
  const progress = (m: string): void => void io.stdout.write(`${s.dim(m)}\n`);
  switch (args.command) {
    case 'create':
      return runCreate(args, io, s);
    case 'add':
      out(
        reportAdd(
          await add({
            cwd,
            modules: args.positionals,
            registry: str(f.registry),
            force: f.force === true,
            replace: f.replace === true,
            programName: io.programName,
            noInstall: f['no-install'] === true,
            onProgress: progress,
          }),
          s
        )
      );
      return 0;
    case 'remove':
      out(
        reportRemove(
          await remove({ cwd, modules: args.positionals, noInstall: f['no-install'] === true }),
          s
        )
      );
      return 0;
    case 'gen': {
      const r = await genCommand({ cwd, check: f.check === true });
      out(reportGen(r, s, io.programName));
      return r.check && !r.upToDate ? 1 : 0;
    }
    case 'migrate': {
      const r = await migrate({ cwd, check: f.check === true });
      out(reportMigrate(r, f.check === true));
      return f.check === true && r.pending ? 1 : 0;
    }
    case 'status': {
      const r = await status({ cwd, module: args.positionals[0] });
      out(reportStatus(r, s));
      return 0;
    }
    case 'diff': {
      const text = await diff({ cwd, module: args.positionals[0] });
      io.stdout.write(text === '' ? 'No changes since install.\n' : text);
      return 0;
    }
    case 'build': {
      const r = await buildApi({ cwd });
      for (const w of r.warnings) io.stderr.write(`build: ${w}\n`);
      return 0;
    }
    case 'test': {
      const r = await testModules({
        cwd,
        module: args.positionals[0],
        onOutput: chunk => void io.stdout.write(chunk),
      });
      if (r.output && r.modules.length === 0) io.stdout.write(r.output);
      return r.ok ? 0 : 1;
    }
    case 'update': {
      if (!args.positionals[0]) {
        out(reportUpdateList(await listUpdates({ cwd }), s));
        return 0;
      }
      const r = await update({
        cwd,
        module: args.positionals[0],
        to: str(f.to),
        dryRun: f['dry-run'] === true,
      });
      out(reportUpdate(r, s));
      // A dry run only plans, so conflicts in the plan are not a failure.
      return !r.dryRun && (r.conflicts.length > 0 || r.manifestConflicts.length > 0) ? 1 : 0;
    }
    case 'pack': {
      const r = await pack({
        cwd,
        dir: args.positionals[0],
        out: str(f.out),
        registry: str(f.registry),
        dialects: csv(f.dialect),
        skipRun: f['skip-run'] === true,
        requireAllDialects: f['require-all-dialects'] === true,
        keep: f.keep === true,
        packageManager: str(f.pm) as PackageManager | undefined,
        link: f.link === true,
        linkMoro: str(f['link-moro']),
        linkClient: str(f['link-client']),
        env: io.env,
        onProgress: progress,
      });
      out(reportPack(r, s));
      return r.ok ? 0 : 1;
    }
    case 'doctor': {
      const r = await doctor({ cwd, replicas: f.replicas === true });
      out(reportDoctor(r, s));
      return r.ok ? 0 : 1;
    }
    case 'list':
      out(reportList(await list({ cwd, registry: str(f.registry) })));
      return 0;
    case 'registry build': {
      const outDir = str(f.out);
      if (!outDir)
        throw new UsageError(
          '--out is required.',
          `Usage: ${io.programName ?? DEFAULT_PROGRAM} ${COMMANDS['registry build'].usage}`
        );
      const r = await registryBuild({
        from: resolve(cwd, str(f.from) ?? '.'),
        out: resolve(cwd, outDir),
      });
      out([
        `Built a registry with ${r.modules.length} modules and ${r.stacks.length} stacks in ${outDir}.`,
      ]);
      return 0;
    }
    case 'deploy images': {
      const r = await deployImages({
        cwd,
        tag: str(f.tag),
        push: f.push === true,
        registry: str(f.registry),
        onProgress: progress,
      });
      out([
        '',
        ...r.images.map(
          i =>
            `${i.ref}  ${formatBytes(i.bytes)}  (${(i.ms / 1000).toFixed(0)}s${i.pushed ? ', pushed' : ''})`
        ),
      ]);
      return 0;
    }
    case 'dev': {
      const result = await dev({
        cwd,
        noServices: f['no-services'] === true,
        down: f.down === true,
        verbose: f.verbose === true,
        signal: io.signal,
        onOutput: (unit, line) => {
          const label = `${unit.padEnd(6)}|`;
          io.stdout.write(`${colour(label, UNIT_COLORS[unit], io)} ${line}\n`);
        },
      });
      return result.exitCode;
    }
    default:
      io.stdout.write(`${helpText(undefined, io.programName)}\n`);
      return args.command ? 1 : 0;
  }
}

function colour(text: string, code: number, io: CliIo): string {
  const on = io.stdout.isTTY === true && io.env.NO_COLOR === undefined;
  return on ? `\x1b[${code}m${text}\x1b[39m` : text;
}

/** Runs the CLI with `argv` (without node and script) and returns the exit code. */
export async function run(argv: readonly string[], io: Partial<CliIo> = {}): Promise<number> {
  try {
    return await runCommand(argv, io);
  } finally {
    // The bundled registry is a scratch folder; nothing outlives the command that built it.
    disposeBundledRegistry();
  }
}

async function runCommand(argv: readonly string[], io: Partial<CliIo>): Promise<number> {
  const program = io.programName ?? DEFAULT_PROGRAM;
  // Commands outside this file quote `"morojs-stacks <cmd>"` in their hints; retarget those.
  const rename = <W extends { write(s: string): unknown; isTTY?: boolean }>(w: W): W =>
    program === DEFAULT_PROGRAM
      ? w
      : ({
          isTTY: w.isTTY,
          write: (text: string) => w.write(text.replaceAll('"morojs-stacks ', `"${program} `)),
        } as W);
  const stdout = io.stdout ?? process.stdout;
  const full: CliIo = {
    stdout: rename(stdout),
    stderr: rename(io.stderr ?? process.stderr),
    programName: program,
    cwd: io.cwd ?? process.cwd(),
    env: io.env ?? process.env,
    interactive: io.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true),
    signal: io.signal,
  };
  const style = makeStyle(full.stdout.isTTY === true && full.env.NO_COLOR === undefined);
  try {
    const args = parseArgs(argv, program);
    if (args.cwd) full.cwd = resolve(full.cwd, args.cwd);
    if (args.version) {
      full.stdout.write(`${packageVersion()}\n`);
      return 0;
    }
    if (args.help || !args.command) {
      full.stdout.write(`${helpText(args.command, program)}\n`);
      return 0;
    }
    if (args.command === 'dev' && !full.signal) {
      // eslint-disable-next-line no-undef
      const controller = new AbortController();
      const stop = (): void => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      full.signal = controller.signal;
      try {
        return await dispatch(args, full, style);
      } finally {
        process.off('SIGINT', stop);
        process.off('SIGTERM', stop);
      }
    }
    return await dispatch(args, full, style);
  } catch (err) {
    const e = err as Error;
    full.stderr.write(`${style.red('error')}: ${e.message}\n`);
    if (err instanceof CliError && err.hint) full.stderr.write(`${err.hint}\n`);
    if (
      !(err instanceof CliError) &&
      !(err instanceof InstallError) &&
      process.env.MOROJS_STACKS_DEBUG
    ) {
      full.stderr.write(`${e.stack ?? ''}\n`);
    }
    return err instanceof UsageError ? 2 : 1;
  }
}
