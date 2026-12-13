// Lists every morojs-stacks-* entry in the OS temp directory with its size and age. Exits 1 when
// any exists; --clean removes them. Run: npx tsx tests/integration/_lib/check-temp.ts [--clean]
import { execFileSync } from 'node:child_process';
import { readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const clean = process.argv.includes('--clean');
const dir = tmpdir();

function sizeOf(path: string): number {
  try {
    // du is orders of magnitude faster than walking a node_modules tree from here.
    return Number(execFileSync('du', ['-sk', path], { encoding: 'utf8' }).split('\t')[0]) * 1024;
  } catch {
    return 0;
  }
}
const human = (n: number): string =>
  n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(2)} GB` : `${(n / 2 ** 20).toFixed(1)} MB`;
const age = (ms: number): string =>
  ms >= 3_600_000 ? `${(ms / 3_600_000).toFixed(1)} h` : `${Math.round(ms / 60_000)} min`;

const entries = readdirSync(dir)
  .filter(n => n.startsWith('morojs-stacks-'))
  .sort();
let total = 0;
for (const name of entries) {
  const path = join(dir, name);
  let ageMs = 0;
  try {
    ageMs = Date.now() - statSync(path).mtimeMs;
  } catch {
    continue;
  }
  const size = sizeOf(path);
  total += size;
  console.log(`${human(size).padStart(10)}  ${age(ageMs).padStart(8)}  ${path}`);
  if (clean) rmSync(path, { recursive: true, force: true });
}
console.log(
  `${entries.length} entr${entries.length === 1 ? 'y' : 'ies'} in ${dir}, ${human(total)} total`
);
if (clean) console.log('removed');
process.exit(entries.length > 0 && !clean ? 1 : 0);
