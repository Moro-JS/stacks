// Capability, dialect and kit-version rules for a set of manifests; shared with `doctor`.
import { readFileSync } from 'node:fs';
import semver from 'semver';
import type { CapabilityName } from '../kit/capabilities.js';
import type { Manifest } from '../kit/manifest.js';
import { orderModules, type PlannedModule } from '../kit/resolve.js';
import type { ProjectDialect } from './types.js';

/** The kit's own event bus, schedules and data access run on these, so a project always needs a provider. */
export const KIT_REQUIRED: readonly string[] = ['db', 'queue'];

/** Capabilities the kit builds itself, so no module provides them. */
export const KIT_PROVIDED: readonly string[] = ['events'];

let cachedVersion: string | undefined;

/** Version of this package, read at runtime (the same path works from src/ and dist/). */
export function kitVersion(): string {
  cachedVersion ??= JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    .version as string;
  return cachedVersion;
}

export function checkSelection(
  manifests: readonly Manifest[],
  dialect: ProjectDialect
): { problems: string[]; order: string[] } {
  const problems: string[] = [];
  const providers = new Map<CapabilityName, string>();

  for (const m of manifests) {
    for (const cap of m.provides) {
      const other = providers.get(cap);
      if (other) {
        problems.push(
          `capability "${cap}" is provided by both "${other}" and "${m.name}"; install only one`
        );
      } else providers.set(cap, m.name);
    }
  }
  // The kit builds the event bus itself; no module may claim it.
  if (providers.has('events')) {
    problems.push(
      `module "${providers.get('events')}" provides "events", which the kit builds itself`
    );
  }

  if (manifests.length > 0) {
    for (const cap of KIT_REQUIRED) {
      if (!providers.has(cap as CapabilityName)) {
        problems.push(`the kit requires "${cap}", but no installed module provides it`);
      }
    }
  }

  for (const m of manifests) {
    for (const cap of m.requires) {
      if (KIT_PROVIDED.includes(cap) || providers.has(cap)) continue;
      problems.push(`module "${m.name}" requires "${cap}", but no installed module provides it`);
    }
    const hasTables = m.server.tables !== undefined;
    if (m.databases ? !m.databases.includes(dialect) : hasTables) {
      problems.push(
        m.databases
          ? `module "${m.name}" supports ${m.databases.join(', ')}, not ${dialect}`
          : `module "${m.name}" has tables but does not declare which databases it supports`
      );
    }
    if (semver.validRange(m.stacks) === null) {
      problems.push(`module "${m.name}" has an invalid "stacks" range "${m.stacks}"`);
    } else if (!semver.satisfies(kitVersion(), m.stacks, { includePrerelease: true })) {
      problems.push(`module "${m.name}" needs @morojs/stacks ${m.stacks}, this is ${kitVersion()}`);
    }
  }

  let order: string[] = [];
  try {
    // orderModules reads only each module's manifest.
    const planned = manifests.map(manifest => ({ manifest }) as unknown as PlannedModule);
    order = orderModules(planned, providers).map(p => p.manifest.name);
  } catch (err) {
    const cycle = (err as { problems?: string[] }).problems ?? [(err as Error).message];
    problems.push(...cycle.map(c => `modules depend on each other in a cycle: ${c}`));
    order = manifests.map(m => m.name);
  }
  return { problems, order };
}
