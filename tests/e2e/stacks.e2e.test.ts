// The non-negotiable per-stack integration test (strategy §3.6 / principle #6):
// every stack must boot into a running app and serve.
//
// Each stack boots in its OWN fresh Node process (one app per process, as in
// production) against the BUILT dist. This avoids jest's ESM VM quirks (MoroJS
// uses require.resolve internally) and cross-app resource accumulation. Run
// `npm run build` first (the `pretest` hook does this for `npm test`).
import { describe, test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { STACK_NAMES } from '../../src/stacks/registry.js';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const runner = resolve(packageRoot, 'tests', 'e2e', 'boot-stacks.mjs');
const distEntry = resolve(packageRoot, 'dist', 'index.js');

function bootStack(stack: string): { code: number; output: string } {
  try {
    const output = execFileSync('node', [runner, stack], {
      cwd: packageRoot,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { code: 0, output };
  } catch (err: any) {
    return { code: err.status ?? 1, output: `${err.stdout ?? ''}${err.stderr ?? ''}` };
  }
}

describe('every stack boots and serves', () => {
  test('dist is built (run `npm run build` first)', () => {
    expect(existsSync(distEntry)).toBe(true);
  });

  test.each(STACK_NAMES)(
    '%s stack boots and serves',
    stack => {
      const { code, output } = bootStack(stack);
      if (code !== 0) {
        // Surface the runner output so failures are diagnosable.
        throw new Error(`Stack "${stack}" failed to boot:\n${output}`);
      }
      expect(output).toContain('PASS');
      expect(output).not.toContain('FAIL');
    },
    30000
  );
});
