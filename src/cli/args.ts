// Argument parsing and help text. No dependencies: the table below drives both.
import { UsageError } from './errors.js';

type FlagType = 'string' | 'boolean';
interface FlagSpec {
  type: FlagType;
  alias?: string;
  help: string;
  value?: string;
}
interface CommandSpec {
  summary: string;
  usage: string;
  /** How many positional arguments the command takes. */
  positionals: 'none' | 'one' | 'many' | 'optional';
  flags: Record<string, FlagSpec>;
}

const REGISTRY_FLAG: FlagSpec = {
  type: 'string',
  value: '<url|path|bundled>',
  help: 'registry to use instead of the configured one',
};
const NO_INSTALL: FlagSpec = { type: 'boolean', help: "skip the package manager's install" };

export const COMMANDS: Record<string, CommandSpec> = {
  create: {
    summary: 'scaffold a project, install modules, run gen',
    usage:
      'create <name> [--database postgres|mysql|sqlite] [--stack <name> | --modules a,b] [--pm pnpm|npm]',
    positionals: 'optional',
    flags: {
      database: {
        type: 'string',
        value: 'postgres|mysql|sqlite',
        help: 'database (sqlite needs no server)',
      },
      stack: { type: 'string', value: '<name>', help: 'a stack from the registry' },
      modules: { type: 'string', value: 'a,b', help: 'modules to install (names, URLs or paths)' },
      pm: {
        type: 'string',
        value: 'pnpm|npm',
        help: 'package manager (default: the one that launched the CLI)',
      },
      registry: { ...REGISTRY_FLAG, help: 'registry for modules (default: the public one)' },
      'no-install': NO_INSTALL,
      link: { type: 'boolean', help: 'use local checkouts of @morojs/stacks, moro and client' },
      'link-moro': {
        type: 'string',
        value: '<dir>',
        help: 'checkout of @morojs/moro (or MORO_LINK_MORO)',
      },
      'link-client': {
        type: 'string',
        value: '<dir>',
        help: 'checkout of @morojs/client (or MORO_LINK_CLIENT)',
      },
    },
  },
  add: {
    summary: 'install modules, then gen',
    usage: 'add <module...> [--replace]',
    positionals: 'many',
    flags: {
      registry: REGISTRY_FLAG,
      force: { type: 'boolean', help: 'reinstall modules that are already installed' },
      replace: {
        type: 'boolean',
        help: 'swap an installed provider for the new one that provides the same capability',
      },
      'no-install': NO_INSTALL,
    },
  },
  remove: {
    summary: 'uninstall modules, then gen',
    usage: 'remove <module...>',
    positionals: 'many',
    flags: { 'no-install': NO_INSTALL },
  },
  gen: {
    summary: 'regenerate derived files',
    usage: 'gen [--check]',
    positionals: 'none',
    flags: { check: { type: 'boolean', help: 'write nothing; fail if any file would change' } },
  },
  dev: {
    summary: 'run services, migrate, api, worker and web',
    usage: 'dev [--no-services | --down] [--verbose]',
    positionals: 'none',
    flags: {
      'no-services': { type: 'boolean', help: 'do not start backing services' },
      down: { type: 'boolean', help: 'stop the backing services and exit' },
      verbose: { type: 'boolean', help: "show the framework's start-up log lines" },
    },
  },
  migrate: {
    summary: 'generate a migration if the tables changed, then apply it',
    usage: 'migrate [--check]',
    positionals: 'none',
    flags: { check: { type: 'boolean', help: 'report whether a migration would be generated' } },
  },
  status: {
    summary: 'files changed, added or deleted since install',
    usage: 'status [module]',
    positionals: 'optional',
    flags: {},
  },
  diff: {
    summary: 'local changes against the installed version',
    usage: 'diff <module>',
    positionals: 'one',
    flags: {},
  },
  build: {
    summary: "bundle the api's entry files for the server image (run by apps/api's build script)",
    usage: 'build',
    positionals: 'none',
    flags: {},
  },
  test: {
    summary: "run the api's and the installed modules' tests on the test database",
    usage: 'test [module]',
    positionals: 'optional',
    flags: {},
  },
  pack: {
    summary: 'check a module and add it to a registry folder',
    usage:
      'pack <module folder> [--out <dir>] [--registry <url|path>] [--dialect a,b] [--skip-run]',
    positionals: 'one',
    flags: {
      out: { type: 'string', value: '<dir>', help: 'registry folder to add the version to' },
      registry: {
        ...REGISTRY_FLAG,
        help: 'registry to resolve required capabilities from and to compare against',
      },
      dialect: { type: 'string', value: 'a,b', help: 'dialects to run on (default: all runnable)' },
      'skip-run': { type: 'boolean', help: 'do not install, boot or test the module' },
      'require-all-dialects': {
        type: 'boolean',
        help: 'fail when a dialect cannot run here (no PACK_POSTGRES_URL / PACK_MYSQL_URL)',
      },
      keep: { type: 'boolean', help: 'keep the temporary projects' },
      pm: { type: 'string', value: 'pnpm|npm', help: 'package manager for the temporary projects' },
      link: { type: 'boolean', help: 'use local checkouts of @morojs/stacks, moro and client' },
      'link-moro': { type: 'string', value: '<dir>', help: 'checkout of @morojs/moro' },
      'link-client': { type: 'string', value: '<dir>', help: 'checkout of @morojs/client' },
    },
  },
  update: {
    summary: 'move an installed module to a newer version, keeping your edits',
    usage: 'update [module] [--to <version>] [--dry-run]',
    positionals: 'optional',
    flags: {
      to: { type: 'string', value: '<version>', help: 'version to move to (default: the latest)' },
      'dry-run': { type: 'boolean', help: 'print the plan and write nothing' },
    },
  },
  doctor: {
    summary: 'check the project',
    usage: 'doctor [--replicas]',
    positionals: 'none',
    flags: { replicas: { type: 'boolean', help: 'add the scale checks' } },
  },
  list: {
    summary: 'modules and stacks in the configured registries',
    usage: 'list [--registry <url|path>]',
    positionals: 'none',
    flags: { registry: REGISTRY_FLAG },
  },
  'deploy images': {
    summary: 'build the server and web images with Docker',
    usage: 'deploy images [--tag <tag>] [--push] [--registry <prefix>]',
    positionals: 'none',
    flags: {
      tag: { type: 'string', value: '<tag>', help: 'image tag (default: latest)' },
      push: { type: 'boolean', help: 'push both images after building them' },
      registry: {
        type: 'string',
        value: '<prefix>',
        help: 'prefix for the image names, e.g. ghcr.io/acme',
      },
    },
  },
  'registry build': {
    summary: 'build a static registry from a folder of modules',
    usage: 'registry build --out <dir> [--from <dir>]',
    positionals: 'none',
    flags: {
      from: {
        type: 'string',
        value: '<dir>',
        help: 'folder with modules/, providers/, stacks/ (default: .)',
      },
      out: { type: 'string', value: '<dir>', help: 'folder to write the registry to' },
    },
  },
};

export type FlagValues = Record<string, string | boolean | undefined>;

export interface ParsedArgs {
  command?: string;
  positionals: string[];
  flags: FlagValues;
  help: boolean;
  version: boolean;
  /** Working directory override (`--cwd`), mainly for scripts and tests. */
  cwd?: string;
}

export const DEFAULT_PROGRAM = 'morojs-stacks';

/** Flags that take a value in some command, so a flag before the command can be skipped whole. */
function takesValue(name: string): boolean {
  if (name === 'cwd') return true;
  return Object.values(COMMANDS).some(c => c.flags[name]?.type === 'string');
}

/**
 * Finds the command among the leading tokens, so global flags can come first
 * (`--cwd x list`). Returns the index of its first word, or -1.
 */
function findCommand(argv: readonly string[]): number {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') return -1;
    if (!arg.startsWith('-')) return i;
    if (arg.startsWith('--') && !arg.includes('=') && takesValue(arg.slice(2))) i++;
  }
  return -1;
}

export function parseArgs(argv: readonly string[], program: string = DEFAULT_PROGRAM): ParsedArgs {
  const out: ParsedArgs = { positionals: [], flags: {}, help: false, version: false };
  const rest = [...argv];
  let command: string | undefined;
  const at = findCommand(rest);
  if (at !== -1) {
    command = rest.splice(at, 1)[0];
    // The subcommand is the next word, wherever the flags in between are.
    if (command === 'registry' || command === 'deploy') {
      const subAt = rest.findIndex((a, i) => i >= at && !a.startsWith('-'));
      if (subAt !== -1) command = `${command} ${rest.splice(subAt, 1)[0]}`;
    }
  }
  const spec = command ? COMMANDS[command] : undefined;
  if (command && !spec) {
    throw new UsageError(
      command === 'registry'
        ? 'Missing subcommand: use "registry build".'
        : command === 'deploy'
          ? 'Missing subcommand: use "deploy images".'
          : `Unknown command "${command}".`,
      `Run "${program} --help" to see the commands.`
    );
  }
  out.command = command;

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--') {
      out.positionals.push(...rest.slice(i + 1));
      break;
    }
    if (arg === '-h' || arg === '--help') {
      out.help = true;
    } else if (arg === '-v' || arg === '--version') {
      out.version = true;
    } else if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      let inline = eq === -1 ? undefined : arg.slice(eq + 1);
      if (name === 'cwd') {
        const value = inline ?? rest[++i];
        if (!value) throw new UsageError('--cwd needs a folder.');
        out.cwd = value;
        continue;
      }
      const flag = spec?.flags[name];
      if (!flag) {
        throw new UsageError(
          `Unknown option --${name}${command ? ` for "${command}"` : ''}.`,
          command ? `Run "${program} ${command} --help".` : undefined
        );
      }
      if (flag.type === 'boolean') {
        if (inline !== undefined) throw new UsageError(`--${name} does not take a value.`);
        out.flags[name] = true;
      } else {
        inline ??= rest[++i];
        if (inline === undefined || (eq === -1 && inline.startsWith('--'))) {
          throw new UsageError(`--${name} needs a value${flag.value ? ` (${flag.value})` : ''}.`);
        }
        out.flags[name] = inline;
      }
    } else if (arg.startsWith('-') && arg.length > 1) {
      throw new UsageError(`Unknown option ${arg}.`);
    } else {
      out.positionals.push(arg);
    }
  }

  if (spec && !out.help) {
    const n = out.positionals.length;
    const bad =
      (spec.positionals === 'none' && n > 0) ||
      (spec.positionals === 'one' && n !== 1) ||
      (spec.positionals === 'many' && n === 0) ||
      (spec.positionals === 'optional' && n > 1);
    if (bad) {
      throw new UsageError(
        n === 0
          ? 'A required argument is missing.'
          : `Unexpected argument "${out.positionals[spec.positionals === 'none' ? 0 : 1] ?? out.positionals[0]}".`,
        `Usage: ${program} ${spec.usage}`
      );
    }
  }
  return out;
}

export function helpText(command?: string, program: string = DEFAULT_PROGRAM): string {
  const spec = command ? COMMANDS[command] : undefined;
  if (spec && command) {
    const lefts = Object.entries(spec.flags).map(
      ([name, f]) => `  --${name}${f.value ? ` ${f.value}` : ''}`
    );
    // Wide enough for the longest option, plus a gap, so no value runs into its description.
    const width = Math.max(34, ...lefts.map(l => l.length + 2));
    const flags = Object.values(spec.flags).map((f, i) => `${lefts[i].padEnd(width)}${f.help}`);
    return [
      `${program} ${spec.usage}`,
      '',
      spec.summary,
      ...(flags.length ? ['', 'Options:', ...flags] : []),
    ].join('\n');
  }
  const rows = Object.entries(COMMANDS).map(([name, c]) => `  ${name.padEnd(16)}${c.summary}`);
  return [
    `${program}: create and manage MoroJS projects made of modules`,
    '',
    `Usage: ${program} <command> [options]`,
    '',
    'Commands:',
    ...rows,
    '',
    'Options:',
    '  -h, --help       show help (also after a command)',
    '  -v, --version    show the version',
    '  --cwd <dir>      run as if started in <dir>',
    '',
    'Examples:',
    `  ${program} create my-app --database postgres --pm pnpm`,
    `  ${program} add ./other-project/modules/notes`,
  ].join('\n');
}
