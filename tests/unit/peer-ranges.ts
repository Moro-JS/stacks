// Range helpers for checking the versions the CLI writes against the ranges
// the installed framework declares for its optional integrations.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

type Version = [major: number, minor: number, patch: number];

function parseVersion(text: string): Version {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  if (!match) throw new Error(`No x.y.z version in "${text}"`);
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compare(a: Version, b: Version): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** The first version above everything `^floor` admits. */
function caretCeiling(floor: Version): Version {
  if (floor[0] > 0) return [floor[0] + 1, 0, 0];
  if (floor[1] > 0) return [0, floor[1] + 1, 0];
  return [0, 0, floor[2] + 1];
}

/** `@morojs/moro`'s `peerDependencies`, read from the copy this package resolves. */
export function frameworkPeerRanges(): Record<string, string> {
  const manifestPath = createRequire(import.meta.url).resolve('@morojs/moro/package.json');
  return JSON.parse(readFileSync(manifestPath, 'utf8')).peerDependencies ?? {};
}

/**
 * Whether the lowest version `range` admits is inside `peerRange`. `range` is a
 * single `^x.y.z` or `>=x.y.z`; `peerRange` is one or more of those joined by `||`.
 */
export function floorIsWithin(range: string, peerRange: string): boolean {
  const floor = parseVersion(range);
  return peerRange.split('||').some(term => {
    const text = term.trim();
    const termFloor = parseVersion(text);
    if (compare(floor, termFloor) < 0) return false;
    if (text.startsWith('>=')) return true;
    if (text.startsWith('^')) return compare(floor, caretCeiling(termFloor)) < 0;
    throw new Error(`Unsupported range term "${text}" in "${peerRange}"`);
  });
}

/**
 * The `name@range` entries of `ranges` whose lowest admitted version the
 * framework's peer range for that package rejects. Packages the framework
 * declares no peer range for are not checked.
 */
export function belowFrameworkPeers(ranges: Record<string, string>): string[] {
  const peers = frameworkPeerRanges();
  return Object.entries(ranges)
    .filter(([name, range]) => peers[name] !== undefined && !floorIsWithin(range, peers[name]))
    .map(([name, range]) => `${name}@${range} (framework accepts ${peers[name]})`);
}
