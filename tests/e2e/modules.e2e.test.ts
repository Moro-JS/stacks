// Per-module integration test: every addable module must boot from its template
// source and serve. Each module boots in its own fresh Node process (via tsx, so it
// can import the .ts templates directly), mirroring `add <module>` into a real app.
import { describe, test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODULE_NAMES } from '../../src/cli/modules.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const runner = resolve(packageRoot, 'tests', 'e2e', 'boot-modules.mjs');

function bootModule(name: string): { code: number; output: string } {
  try {
    const output = execFileSync('node', ['--import', 'tsx', runner, name], {
      cwd: packageRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { code: 0, output };
  } catch (err: any) {
    return { code: err.status ?? 1, output: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('every module boots and serves', () => {
  test.each(MODULE_NAMES)(
    '%s module boots and serves',
    name => {
      const { code, output } = bootModule(name);
      if (code !== 0) {
        throw new Error(`Module "${name}" failed to boot:\n${output}`);
      }
      expect(output).toContain('PASS');
      expect(output).not.toContain('FAIL');
    },
    30000
  );
});
