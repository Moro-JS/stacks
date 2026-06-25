#!/usr/bin/env node
// morojs-stacks — standalone CLI for the @morojs/stacks catalog. Dependency-free
// arg parsing; the real work lives in dist/cli (the same API the MoroJS CLI uses).
import {
  scaffoldStack,
  ejectStack,
  formatStackList,
  formatStackDescription,
  STACK_NAMES,
  addModule,
  formatModuleList,
  MODULE_NAMES,
} from '../dist/cli/index.js';

function parseFlags(args) {
  const positionals = [];
  const flags = {};
  for (const arg of args) {
    if (arg.startsWith('--')) {
      const [key, value] = arg.slice(2).split('=');
      flags[key] = value === undefined ? true : value;
    } else {
      positionals.push(arg);
    }
  }
  return { positionals, flags };
}

function usage() {
  console.log(`morojs-stacks — MoroJS stack catalog & scaffolder

Usage:
  morojs-stacks list                         List available stacks
  morojs-stacks describe <stack>             Show what a stack composes
  morojs-stacks new <name> --stack=<stack>   Scaffold a new project
       [--runtime=node] [--database=none] [--pm=npm] [--force] [--link]
  morojs-stacks eject <stack> [--dir=.] [--force]
                                             Expand a preset into your source
  morojs-stacks modules                      List addable modules
  morojs-stacks add <module> [--dir=.] [--force]
                                             Add a functional module to a project

  --link   point @morojs/stacks at this local package (pre-publish testing)

Stacks: ${STACK_NAMES.join(', ')}

Examples:
  morojs-stacks new my-api --stack=api
  morojs-stacks new my-saas --stack=saas --database=postgres
  morojs-stacks eject saas
`);
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { positionals, flags } = parseFlags(rest);

  switch (command) {
    case 'list':
    case 'ls':
      console.log(formatStackList());
      break;

    case 'describe':
    case 'info': {
      const name = positionals[0];
      if (!name) throw new Error('Usage: morojs-stacks describe <stack>');
      console.log(formatStackDescription(name));
      break;
    }

    case 'new':
    case 'init':
    case 'create': {
      const projectName = positionals[0];
      const stack = flags.stack || flags.s;
      if (!projectName) throw new Error('Usage: morojs-stacks new <name> --stack=<stack>');
      if (!stack) throw new Error(`Missing --stack=<stack>. Stacks: ${STACK_NAMES.join(', ')}`);
      const outcome = await scaffoldStack({
        projectName,
        stack,
        runtime: flags.runtime,
        database: flags.database,
        packageManager: flags.pm || flags['package-manager'],
        force: Boolean(flags.force),
        link: Boolean(flags.link),
      });
      console.log(`\n✅ Scaffolded "${stack}" stack into ${outcome.projectDir}\n`);
      console.log('Next steps:');
      console.log(`  cd ${projectName === '.' ? '.' : projectName}`);
      console.log(`  ${flags.pm || 'npm'} install`);
      console.log(`  ${flags.pm || 'npm'} run dev\n`);
      if (!flags.link) {
        console.log(
          'If `install` 404s on @morojs/stacks (not published yet), re-run with --link.\n'
        );
      }
      if (outcome.postInstallNotes.length) {
        console.log('Notes:');
        for (const note of outcome.postInstallNotes) console.log(`  • ${note}`);
        console.log('');
      }
      break;
    }

    case 'modules':
    case 'mods': {
      console.log(formatModuleList());
      break;
    }

    case 'add': {
      const module = positionals[0];
      if (!module) throw new Error(`Usage: morojs-stacks add <module>. Modules: ${MODULE_NAMES.join(', ')}`);
      const outcome = await addModule({
        module,
        projectDir: flags.dir,
        force: Boolean(flags.force),
      });
      console.log(`\n✅ Added "${module}" module:`);
      for (const file of outcome.written) console.log(`  • ${file}`);
      if (outcome.wired) console.log('  • src/index.ts (wired)');
      if (Object.keys(outcome.dependencies).length) {
        console.log(`\nNew dependencies: ${Object.keys(outcome.dependencies).join(', ')} — run install.`);
      }
      console.log('');
      for (const note of outcome.notes) console.log(`  ${note}`);
      console.log('');
      break;
    }

    case 'eject': {
      const stack = positionals[0];
      if (!stack) throw new Error('Usage: morojs-stacks eject <stack>');
      const outcome = await ejectStack({
        stack,
        projectDir: flags.dir,
        force: Boolean(flags.force),
      });
      console.log(`\n✅ Ejected "${stack}" into your project:`);
      for (const file of outcome.written) console.log(`  • ${file}`);
      if (outcome.rewiredEntry) console.log(`  • ${outcome.rewiredEntry} (import rewired)`);
      console.log('');
      for (const note of outcome.notes) console.log(`  ${note}`);
      console.log('');
      break;
    }

    case 'help':
    case '--help':
    case '-h':
    case undefined:
      usage();
      break;

    default:
      console.error(`Unknown command: ${command}\n`);
      usage();
      process.exitCode = 1;
  }
}

main().catch(err => {
  console.error(`\n❌ ${err.message}\n`);
  process.exitCode = 1;
});
