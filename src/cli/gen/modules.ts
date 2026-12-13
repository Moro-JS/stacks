import type { Project } from '../types.js';
import { GENERATED_HEADER, identFor, packageName, partExists } from './shared.js';

/** Typed so an empty list is not `never[]`. */
function listFile(typeImport: string, type: string, imports: string[], names: string[]): string {
  const body = names.length ? `[\n${names.map(n => `  ${n},`).join('\n')}\n]` : '[]';
  const all = [typeImport, ...imports].join('\n');
  return `${GENERATED_HEADER}\n\n${all}\n\nexport const modules: ${type}[] = ${body};\n`;
}

function camel(name: string): string {
  return name.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase());
}

export function genModuleLists(project: Project): Record<string, string> {
  const server = project.modules.filter(m => m.manifest.server?.entry && partExists(m, 'server'));
  const web = project.modules.filter(m => m.manifest.web?.next?.register && partExists(m, 'web'));
  const transpile = [
    ...project.modules.filter(m => partExists(m, 'web')).map(m => packageName(m.name, 'web')),
    ...project.modules
      .filter(m => partExists(m, 'contract'))
      .map(m => packageName(m.name, 'contract')),
    '@stack/ui',
  ].sort();

  return {
    'apps/api/src/modules.gen.ts': listFile(
      "import type { ModuleDefinition } from '@morojs/stacks/kit';",
      'ModuleDefinition',
      server.map(m => `import ${identFor(m.name)} from '${packageName(m.name, 'server')}';`),
      server.map(m => identFor(m.name))
    ),
    'apps/web/src/modules.gen.ts': listFile(
      "import type { WebModule } from '@morojs/stacks/web';",
      'WebModule',
      web.map(m => `import ${identFor(m.name)} from '${packageName(m.name, 'web')}/register';`),
      web.map(m => identFor(m.name))
    ),
    'apps/web/src/contracts.gen.ts': contractsFile(project),
    'apps/web/modules.gen.mjs':
      `${GENERATED_HEADER}\n\nexport const transpilePackages = [\n` +
      `${transpile.map(n => `  ${JSON.stringify(n)},`).join('\n')}\n];\n`,
  };
}

function contractsFile(project: Project): string {
  const withContract = project.modules.filter(m => partExists(m, 'contract'));
  const imports = withContract.map(
    m => `import { contract as ${identFor(m.name)} } from '${packageName(m.name, 'contract')}';`
  );
  const body = withContract.length
    ? `{\n${withContract.map(m => `  ${camel(m.name)}: ${identFor(m.name)},`).join('\n')}\n}`
    : '{}';
  return (
    `${GENERATED_HEADER}\n\n${imports.length ? `${imports.join('\n')}\n\n` : ''}` +
    `export const contracts = ${body} as const;\n`
  );
}
