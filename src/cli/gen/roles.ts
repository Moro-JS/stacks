import { collectDefaultRoles } from '../../kit/index.js';
import type { Project } from '../types.js';
import { GENERATED_HEADER } from './shared.js';

export function genRoles(project: Project): Record<string, string> {
  const roles = collectDefaultRoles(project.modules.map(m => m.manifest));
  const entries = Object.entries(roles);
  const body = entries.length
    ? `{\n${entries
        .map(
          ([role, list]) =>
            `  ${/^[A-Za-z_$][\w$]*$/.test(role) ? role : JSON.stringify(role)}: [${list.map(p => `'${p}'`).join(', ')}],`
        )
        .join('\n')}\n}`
    : '{}';
  return {
    'apps/api/src/roles.gen.ts':
      `${GENERATED_HEADER}\n` +
      `// What each installed module suggests its permissions be granted to. \`roles.ts\` layers the\n` +
      `// project's own choices on top.\n` +
      `export const moduleRoles = ${body} as const;\n`,
  };
}
