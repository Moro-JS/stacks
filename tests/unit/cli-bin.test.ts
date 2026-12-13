import { afterEach, describe, expect, test } from '@jest/globals';
import { parseArgs, helpText } from '../../src/cli/args.js';
import { run } from '../../src/cli/bin.js';
import { UsageError } from '../../src/cli/errors.js';
import { cleanTempDirs, tempDir } from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      stdout: { write: (s: string) => out.push(s) },
      stderr: { write: (s: string) => err.push(s) },
      env: {},
      interactive: false,
    },
  };
}

describe('parseArgs', () => {
  test('flags, values and positionals', () => {
    const a = parseArgs([
      'create',
      'my-app',
      '--database',
      'mysql',
      '--modules=a,b',
      '--no-install',
      '--link',
    ]);
    expect(a.command).toBe('create');
    expect(a.positionals).toEqual(['my-app']);
    expect(a.flags).toEqual({ database: 'mysql', modules: 'a,b', 'no-install': true, link: true });
  });

  test('two-word command', () => {
    const a = parseArgs(['registry', 'build', '--out', 'r']);
    expect(a.command).toBe('registry build');
    expect(a.flags.out).toBe('r');
  });

  test('help, version and --cwd', () => {
    expect(parseArgs(['gen', '--help']).help).toBe(true);
    expect(parseArgs(['-v']).version).toBe(true);
    expect(parseArgs(['doctor', '--cwd', '/x']).cwd).toBe('/x');
  });

  test('global flags may come before the command', () => {
    const a = parseArgs(['--cwd', 'x', '--registry', 'bundled', 'list']);
    expect(a.command).toBe('list');
    expect(a.cwd).toBe('x');
    expect(a.flags.registry).toBe('bundled');
    expect(parseArgs(['--help', 'gen']).help).toBe(true);
    expect(parseArgs(['--cwd=x', 'create', 'app']).positionals).toEqual(['app']);
    expect(parseArgs(['--cwd', 'x', 'registry', 'build', '--out', 'r']).command).toBe(
      'registry build'
    );
  });

  test('the program name appears in usage text and hints', () => {
    expect(helpText('gen', 'morojs-cli stack')).toContain('morojs-cli stack gen');
    expect(helpText(undefined, 'morojs-cli stack')).not.toContain('morojs-stacks');
    try {
      parseArgs(['add', '--bogus'], 'morojs-cli stack');
    } catch (e) {
      expect((e as UsageError).hint).toContain('morojs-cli stack add --help');
    }
  });

  test.each([
    [['nope']],
    [['gen', '--bogus']],
    [['create', 'a', '--database']],
    [['gen', 'extra']],
    [['add']],
    [['diff']],
    [['gen', '--check=yes']],
    [['registry']],
  ])('rejects %j', argv => {
    expect(() => parseArgs(argv)).toThrow(UsageError);
  });

  test('help lists every command', () => {
    const text = helpText();
    for (const c of [
      'create',
      'add',
      'remove',
      'gen',
      'dev',
      'migrate',
      'status',
      'diff',
      'doctor',
      'list',
      'registry build',
    ]) {
      expect(text).toContain(c);
    }
    expect(helpText('create')).toContain('--database');
  });
});

describe('run', () => {
  test('--help and --version exit 0', async () => {
    const c = capture();
    expect(await run(['--help'], c.io)).toBe(0);
    expect(c.out.join('')).toContain('Commands:');
    const v = capture();
    expect(await run(['--version'], v.io)).toBe(0);
    expect(v.out.join('')).toMatch(/^\d+\.\d+\.\d+/);
  });

  test('a usage error exits 2 with the message on stderr', async () => {
    const c = capture();
    expect(await run(['wat'], c.io)).toBe(2);
    expect(c.err.join('')).toContain('Unknown command "wat"');
  });

  test('outside a project a project command exits 1 and says so', async () => {
    const dir = await tempDir();
    const c = capture();
    expect(await run(['doctor'], { ...c.io, cwd: dir })).toBe(1);
    expect(c.err.join('')).toContain('moro.stack.json');
  });

  test('create without a database exits 2 when not interactive', async () => {
    const dir = await tempDir();
    const c = capture();
    expect(await run(['create', 'x', '--registry', 'bundled'], { ...c.io, cwd: dir })).toBe(2);
    expect(c.err.join('')).toContain('--database');
  });

  test('create without a database names the flag and values, and honours programName', async () => {
    const c = capture();
    const code = await run(['create', 'x'], { ...c.io, programName: 'morojs-cli stack' });
    expect(code).toBe(2);
    const text = c.err.join('');
    expect(text).toContain('--database');
    expect(text).toContain('postgres');
    expect(text).toContain('mysql');
    expect(text).toContain('sqlite');
    expect(text).toContain('Usage: morojs-cli stack create');
  });

  test('-v prints the version and a command may follow global flags', async () => {
    const v = capture();
    expect(await run(['-v'], v.io)).toBe(0);
    expect(v.out.join('')).toMatch(/^\d+\.\d+\.\d+/);
    const dir = await tempDir();
    const c = capture();
    expect(await run(['--cwd', dir, 'doctor'], c.io)).toBe(1);
    expect(c.err.join('')).toContain('moro.stack.json');
  });

  test('create, gen --check and doctor through the bin', async () => {
    const dir = await tempDir();
    const c = capture();
    const base = { ...c.io, cwd: dir };
    expect(
      await run(
        [
          'create',
          'app',
          '--database',
          'mysql',
          '--pm',
          'npm',
          '--registry',
          'bundled',
          '--no-install',
        ],
        base
      )
    ).toBe(0);
    expect(c.out.join('')).toContain('Next steps');
    const inside = { ...c.io, cwd: `${dir}/app` };
    expect(await run(['gen', '--check'], inside)).toBe(0);
    expect(await run(['doctor'], inside)).toBe(0);
    expect(await run(['status'], inside)).toBe(0);
  }, 60_000);
});
