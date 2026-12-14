// Role maps: how the project's `roles.ts` is assembled from module defaults and its own layers.
import type { Roles } from './authorize.js';
import type { Manifest } from './manifest.js';

/** A role's permissions, or `{ replace }` to discard everything earlier layers granted it. */
export type RoleGrant = readonly string[] | { replace: readonly string[] };
export type RoleLayer = Record<string, RoleGrant>;

const ROLE_NAME = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

const normalize = (permissions: Iterable<string>): string[] => {
  const set = new Set(permissions);
  if (set.has('*')) return ['*'];
  return [...set].sort();
};

function listOf(value: unknown, where: string): readonly string[] {
  if (!Array.isArray(value) || value.some(p => typeof p !== 'string' || p === '')) {
    throw new Error(`${where} must be a list of permission names`);
  }
  return value;
}

/**
 * Merges role maps left to right. A later layer adds permissions to a role and never drops
 * earlier ones, unless it gives the role `{ replace: [...] }`. `'*'` swallows the rest.
 */
export function defineRoles(...layers: RoleLayer[]): Roles {
  const acc = new Map<string, Set<string>>();
  layers.forEach((layer, i) => {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) {
      throw new Error(
        `defineRoles: layer ${i} must be an object mapping role names to permissions`
      );
    }
    for (const [role, grant] of Object.entries(layer)) {
      if (!ROLE_NAME.test(role)) {
        throw new Error(`defineRoles: layer ${i}: role name "${role}" must be lower-case kebab`);
      }
      const where = `defineRoles: layer ${i}, role "${role}"`;
      const replace =
        grant !== null && typeof grant === 'object' && !Array.isArray(grant) && 'replace' in grant;
      const list = replace
        ? listOf((grant as { replace: unknown }).replace, `${where}: replace`)
        : listOf(grant, where);
      const set = replace ? new Set<string>() : (acc.get(role) ?? new Set<string>());
      for (const permission of list) set.add(permission);
      acc.set(role, set);
    }
  });
  const out: Roles = {};
  for (const role of [...acc.keys()].sort()) out[role] = normalize(acc.get(role)!);
  return out;
}

/** The union of every manifest's `defaultRoles`; roles and permissions sorted. */
export function collectDefaultRoles(
  manifests: readonly Pick<Manifest, 'defaultRoles'>[]
): Record<string, string[]> {
  const acc = new Map<string, Set<string>>();
  for (const m of manifests) {
    for (const [role, list] of Object.entries(m.defaultRoles ?? {})) {
      const set = acc.get(role) ?? new Set<string>();
      for (const permission of list) set.add(permission);
      acc.set(role, set);
    }
  }
  const out: Record<string, string[]> = {};
  for (const role of [...acc.keys()].sort()) out[role] = normalize(acc.get(role)!);
  return out;
}
