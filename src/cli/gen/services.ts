// Backing services declared by provider manifests, shared by the compose and Helm generators.
import type { Project } from '../types.js';

export type ServiceDecl = NonNullable<Project['modules'][0]['manifest']['services']>[string];

export interface DeclaredService {
  name: string;
  /** The first provider that declared it. */
  owner: string;
  svc: ServiceDecl;
}

/** The path of the first field in which two values differ, or undefined when they are equal. */
function firstDifference(a: unknown, b: unknown, path: string): string | undefined {
  if (a === b) return undefined;
  const isObject = (v: unknown): v is Record<string, unknown> =>
    typeof v === 'object' && v !== null;
  if (!isObject(a) || !isObject(b) || Array.isArray(a) !== Array.isArray(b)) return path;
  const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const key of keys) {
    const found = firstDifference(a[key], b[key], path === '' ? key : `${path}.${key}`);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Every backing service the providers declare, sorted by name. Providers may declare the same
 * service (the Redis cache and the Redis backplane): when the declarations are identical it is
 * listed once; when they differ the providers and the first differing field are named.
 */
export function collectServices(project: Project): DeclaredService[] {
  const services: DeclaredService[] = [];
  for (const mod of project.modules) {
    if (mod.manifest.kind !== 'provider') continue;
    for (const [name, svc] of Object.entries(mod.manifest.services ?? {})) {
      const clash = services.find(s => s.name === name);
      if (!clash) {
        services.push({ name, owner: mod.name, svc });
        continue;
      }
      const field = firstDifference(clash.svc, svc, '');
      if (field !== undefined) {
        throw new Error(
          `Providers "${clash.owner}" and "${mod.name}" both declare the service "${name}" and differ in "${field}".`
        );
      }
    }
  }
  return services.sort((a, b) => (a.name < b.name ? -1 : 1));
}
