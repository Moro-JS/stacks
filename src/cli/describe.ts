// Human-readable rendering of the stack catalog — used by the CLI `list` and
// `describe` commands. Plain strings (no color deps) so it works anywhere.
import { describeStacks, getStackEntry, STACK_NAMES } from '../stacks/registry.js';
import type { StackDescription } from '../contract/types.js';
import { MODULE_REGISTRY, MODULE_NAMES } from './modules.js';

/** Describe every registered stack (default options). */
export function listStacks(): StackDescription[] {
  return describeStacks();
}

/** Describe a single stack by name. */
export function describeStack(name: string): StackDescription {
  const entry = getStackEntry(name);
  if (!entry) {
    throw new Error(`Unknown stack "${name}". Available: ${STACK_NAMES.join(', ')}.`);
  }
  return entry.factory().describe();
}

/** Render the catalog as an aligned text table. */
export function formatStackList(): string {
  const stacks = listStacks();
  const nameWidth = Math.max(...stacks.map(s => s.name.length), 5);
  const header = `${'STACK'.padEnd(nameWidth)}  ${'CATEGORY'.padEnd(9)}  JOB-TO-BE-DONE`;
  const rows = stacks.map(
    s => `${s.name.padEnd(nameWidth)}  ${s.category.padEnd(9)}  ${s.jobToBeDone}`
  );
  return [header, ...rows].join('\n');
}

/** Render the addable-module catalog as an aligned text table. */
export function formatModuleList(): string {
  const nameWidth = Math.max(...MODULE_NAMES.map(n => n.length), 6);
  const header = `${'MODULE'.padEnd(nameWidth)}  DESCRIPTION`;
  const rows = MODULE_NAMES.map(n => `${n.padEnd(nameWidth)}  ${MODULE_REGISTRY[n].description}`);
  return [header, ...rows].join('\n');
}

/** Render a single stack's full description. */
export function formatStackDescription(name: string): string {
  const d = describeStack(name);
  const lines: string[] = [];
  lines.push(`${d.name} — ${d.description}`);
  lines.push('');
  lines.push(`Category:   ${d.category}`);
  lines.push(`Version:    ${d.version}`);
  lines.push(`Runtimes:   ${d.runtimes.join(', ')}`);
  lines.push(`Job:        ${d.jobToBeDone}`);
  lines.push('');
  lines.push('Composes:');
  for (const c of d.composes) lines.push(`  • ${c}`);
  if (d.provides.length) {
    lines.push('');
    lines.push('Provides:');
    for (const p of d.provides) lines.push(`  • ${p}`);
  }
  if (d.peerDependencies.length) {
    lines.push('');
    lines.push('Peer dependencies (install as needed):');
    for (const p of d.peerDependencies) lines.push(`  • ${p.name} ${p.version} — ${p.reason}`);
  }
  return lines.join('\n');
}
