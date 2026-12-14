import { afterEach, describe, expect, test } from '@jest/globals';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cleanManifest, cleanFiles, packWith } from './helpers/cli-pack.js';
import { cleanTempDirs, tempDir } from './helpers/cli-fixtures.js';

afterEach(cleanTempDirs);

const messages = (c: { findings: { message: string }[] }) => c.findings.map(f => f.message);

describe('pack: the clean module', () => {
  test('passes every static check and says the run was skipped', async () => {
    const { result, check } = await packWith({});
    for (const id of ['manifest', 'files', 'imports', 'env']) {
      expect([id, check(id).status, check(id).findings]).toEqual([id, 'pass', []]);
    }
    expect(result.ok).toBe(true);
    expect(result.skippedRun).toBe(true);
    expect(check('run').status).toBe('skipped');
    expect(check('run').notes.join()).toMatch(/--skip-run/);
    expect(result.module).toBe('clean');
  });
});

describe('pack: manifest', () => {
  const fails = async (changes: Record<string, string | null>, pattern: RegExp) => {
    const { check, result } = await packWith(changes);
    expect(check('manifest').status).toBe('fail');
    expect(messages(check('manifest')).join('\n')).toMatch(pattern);
    expect(result.ok).toBe(false);
    return check('manifest');
  };

  test('an invalid manifest is reported with its file', async () => {
    const c = await fails({ 'module.json': cleanManifest({ name: 'Not Kebab' }) }, /name/);
    expect(c.findings[0].file).toBe('module.json');
    expect(c.findings[0].line).toBeGreaterThan(0);
  });
  test('no description', () =>
    fails({ 'module.json': cleanManifest({ description: '  ' }) }, /description/));
  test('a description of more than one line, or over 120 characters', async () => {
    await fails(
      { 'module.json': cleanManifest({ description: 'First line.\nSecond line.' }) },
      /one line of at most 120 characters/
    );
    await fails(
      { 'module.json': cleanManifest({ description: 'x'.repeat(121) }) },
      /one line of at most 120 characters/
    );
    const { check } = await packWith({
      'module.json': cleanManifest({ description: 'x'.repeat(120) }),
    });
    expect(check('manifest').status).toBe('pass');
  });
  test('a published module needs a title of one line and at most 40 characters', async () => {
    const without = JSON.parse(cleanManifest());
    delete without.title;
    await fails(
      { 'module.json': JSON.stringify(without, null, 2) },
      /a published module needs a title/
    );
    await fails({ 'module.json': cleanManifest({ title: 'x'.repeat(41) }) }, /title.*at most 40/);
    await fails({ 'module.json': cleanManifest({ title: 'Two\nlines' }) }, /title.*one line/);
    const { check } = await packWith({ 'module.json': cleanManifest({ title: 'x'.repeat(40) }) });
    expect(check('manifest').status).toBe('pass');
  });
  test('an unknown manifest key is still an error when authoring, even though readers ignore it', async () => {
    const c = await fails({ 'module.json': cleanManifest({ futureKey: 1 }) }, /futureKey/);
    expect(c.findings[0].file).toBe('module.json');
    expect(c.findings[0].message).toMatch(/Unrecognized key/);
  });
  test('no publisher', () =>
    fails({ 'module.json': cleanManifest({ publisher: '' }) }, /publisher/));
  test('a license that is not SPDX', () =>
    fails({ 'module.json': cleanManifest({ license: 'Custom' }) }, /SPDX/));
  test('an SPDX expression is accepted', async () => {
    const { check } = await packWith({
      'module.json': cleanManifest({ license: '(MIT OR Apache-2.0)' }),
    });
    expect(check('manifest').status).toBe('pass');
  });
  test('a kit range that excludes this kit', () =>
    fails({ 'module.json': cleanManifest({ stacks: '^2.0.0' }) }, /current kit version/));
  test('tables without databases', () =>
    fails({ 'module.json': cleanManifest({ databases: undefined }) }, /databases/));
  test('an invalid table', () =>
    fails(
      {
        'server/tables.ts': `import { table, t } from '@morojs/stacks/kit';\nexport const x = table('wrong_name', { id: t.id() });\n`,
      },
      /clean_/
    ));
  test('a file the manifest names does not exist', () =>
    fails({ 'web/register.ts': null }, /web\.next\.register names "\.\/web\/register\.ts"/));
  test('module.json that is not JSON', () => fails({ 'module.json': '{ nope' }, /not valid JSON/));
  test('all problems are reported in one run', async () => {
    const c = await fails(
      {
        'module.json': cleanManifest({ license: 'Custom', stacks: '^2.0.0', databases: undefined }),
      },
      /SPDX/
    );
    expect(c.findings.length).toBeGreaterThanOrEqual(3);
  });
});

describe('pack: files', () => {
  const fails = async (changes: Record<string, string | null>, pattern: RegExp, file?: string) => {
    const { check } = await packWith(changes);
    expect(check('files').status).toBe('fail');
    const hit = check('files').findings.find(f => pattern.test(f.message));
    expect(hit).toBeDefined();
    if (file) expect(hit!.file).toBe(file);
    return check('files');
  };

  test('node_modules', () =>
    fails({ 'server/node_modules/x/index.js': 'x' }, /dependencies folder/, 'server/node_modules'));
  test('build output', () => fails({ 'web/dist/a.js': 'x' }, /build output/, 'web/dist'));
  test('lockfiles', () => fails({ 'pnpm-lock.yaml': 'x' }, /lockfile/, 'pnpm-lock.yaml'));
  test('env files', () => fails({ '.env.local': 'A=1' }, /env files/, '.env.local'));
  test('a hand-written package.json in a part', () =>
    fails(
      { 'contract/package.json': '{"name":"mine","main":"x.js"}' },
      /hand-written package\.json/,
      'contract/package.json'
    ));
  test('a package.json that gen would write is not a finding', async () => {
    const { check } = await packWith({
      'server/package.json': JSON.stringify({
        name: '@modules/clean-server',
        version: '1.0.0',
        private: true,
        type: 'module',
        exports: { '.': './index.ts', './tables': './tables.ts', './*': './*.ts' },
        dependencies: {},
      }),
    });
    expect(check('files').status).toBe('pass');
  });
  test('a file over 256 KB', () =>
    fails({ 'server/big.ts': 'x'.repeat(257 * 1024) }, /256 KB/, 'server/big.ts'));
  test('a binary file', () =>
    fails({ 'web/logo.png': '\u0000\u0001binary' }, /UTF-8 text/, 'web/logo.png'));
  test('a secret: the file is named and the value never is', async () => {
    const key = '-----BEGIN RSA PRIVATE KEY-----\nMIIEabc\n-----END RSA PRIVATE KEY-----\n';
    const c = await fails(
      { 'server/keys.ts': `export const k = \`${key}\`;\n` },
      /private key/,
      'server/keys.ts'
    );
    expect(JSON.stringify(c.findings)).not.toContain('MIIEabc');
    expect(c.findings[0].line).toBeUndefined();
  });
  test('a live token', () =>
    fails(
      { 'server/t.ts': `export const t = 'ghp_${'a'.repeat(36)}';\n` },
      /GitHub token/,
      'server/t.ts'
    ));
});

describe('pack: import boundaries', () => {
  const fails = async (changes: Record<string, string | null>, pattern: RegExp, file: string) => {
    const { check } = await packWith(changes);
    expect(check('imports').status).toBe('fail');
    const hit = check('imports').findings.find(f => pattern.test(f.message));
    expect([file, hit?.file, hit?.line === undefined]).toEqual([file, file, false]);
    return check('imports');
  };
  const contract = (extra: string) => `${cleanFiles()['contract/index.ts']}${extra}\n`;
  const web = (extra: string) => `${cleanFiles()['web/pages/clean.tsx']}${extra}\n`;
  const server = (extra: string) => `${cleanFiles()['server/index.ts']}${extra}\n`;

  test('contract imports only relative files, zod and @morojs/client', async () => {
    await fails(
      { 'contract/index.ts': contract("import x from '../server/tables.js';") },
      /only import files inside contract/,
      'contract/index.ts'
    );
    await fails(
      { 'contract/index.ts': contract("import fs from 'node:fs';") },
      /may only import relative files, zod/,
      'contract/index.ts'
    );
    await fails(
      { 'contract/index.ts': contract("import _ from 'left-pad';") },
      /may only import/,
      'contract/index.ts'
    );
  });
  test('web never imports the server side', async () => {
    await fails(
      { 'web/pages/clean.tsx': web("import { eq } from '@stack/db';") },
      /@stack\/db/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import { sql } from 'drizzle-orm';") },
      /drizzle-orm/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import m from '@morojs/moro';") },
      /@morojs\/moro/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import k from '@morojs/stacks/kit';") },
      /server kit/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import fs from 'node:fs';") },
      /Node built-ins/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import p from 'path';") },
      /Node built-ins/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import s from '../../server/tables.js';") },
      /own server/,
      'web/pages/clean.tsx'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import s from '@modules/clean-server';") },
      /server package/,
      'web/pages/clean.tsx'
    );
  });
  test('server never imports web, react, next or dialect builders', async () => {
    await fails(
      { 'server/index.ts': server("import w from '../web/register.js';") },
      /own web/,
      'server/index.ts'
    );
    await fails(
      { 'server/index.ts': server("import w from '@modules/clean-web/register';") },
      /own web/,
      'server/index.ts'
    );
    await fails(
      { 'server/index.ts': server("import r from 'react';") },
      /react/,
      'server/index.ts'
    );
    await fails(
      { 'server/index.ts': server("import n from 'next/headers';") },
      /next/,
      'server/index.ts'
    );
    await fails(
      { 'server/index.ts': server("import { pgTable } from 'drizzle-orm/pg-core';") },
      /@stack\/db/,
      'server/index.ts'
    );
  });
  test('the three import forms are all seen', async () => {
    await fails(
      { 'server/index.ts': server("export * from 'react';") },
      /react/,
      'server/index.ts'
    );
    await fails(
      { 'server/index.ts': server("const r = await import('react');") },
      /react/,
      'server/index.ts'
    );
    await fails(
      { 'server/index.ts': server("const r = require('react');") },
      /react/,
      'server/index.ts'
    );
  });
  test('comments and strings that look like imports are not imports', async () => {
    const { check } = await packWith({
      'server/index.ts': server(
        "// import x from 'react';\nconst s = \"import y from 'next'\";\nvoid s;"
      ),
    });
    expect(check('imports').status).toBe('pass');
  });
  test('another module: its server or web package is refused', async () => {
    await fails(
      { 'server/index.ts': server("import a from '@modules/other-server';") },
      /another module's server/,
      'server/index.ts'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import a from '@modules/other-web';") },
      /another module's web/,
      'web/pages/clean.tsx'
    );
  });
  test("another module's contract is allowed with a capability, and noted", async () => {
    const { check } = await packWith({
      'server/index.ts': server("import a from '@modules/other-contract';"),
    });
    expect(check('imports').status).toBe('pass');
    expect(check('imports').notes.join()).toContain('@modules/other-contract');
  });
  test("another module's contract without any requires or optional is refused", async () => {
    await fails(
      {
        'module.json': cleanManifest({ requires: [], optional: [] }),
        'server/index.ts': server("import a from '@modules/other-contract';"),
      },
      /no capability/,
      'server/index.ts'
    );
  });
  test('a package no manifest dependency declares', async () => {
    await fails(
      { 'server/index.ts': server("import a from 'lodash/fp';") },
      /"lodash".*does not declare/,
      'server/index.ts'
    );
    await fails(
      { 'web/pages/clean.tsx': web("import a from 'left-pad';") },
      /"left-pad"/,
      'web/pages/clean.tsx'
    );
  });
  test('relative imports out of the module fail, except in tests', async () => {
    await fails(
      { 'server/index.ts': server("import a from '../../../elsewhere/x.js';") },
      /outside the module folder/,
      'server/index.ts'
    );
    const { check } = await packWith({
      'server/tests/a.test.ts': `import q from '../../../queue-db/server/index.js';\nvoid q;\n`,
    });
    expect(check('imports').status).toBe('pass');
    expect(check('imports').notes.join()).toContain('tests only');
  });
});

describe('pack: configuration through ctx.env', () => {
  const server = (extra: string) => `${cleanFiles()['server/index.ts']}${extra}\n`;
  test('an undeclared process.env read in server/ fails; declared, kit and host keys pass', async () => {
    const { check } = await packWith({
      'server/index.ts': server(
        'void [process.env.STRIPE_KEY, process.env.PORT, process.env.CLEAN_KEY, process.env["LOG_LEVEL"], process.env.DATABASE_URL];'
      ),
    });
    expect(check('env').status).toBe('fail');
    expect(messages(check('env'))).toEqual([expect.stringContaining('process.env.STRIPE_KEY')]);
    expect(check('env').findings[0]).toMatchObject({ file: 'server/index.ts' });
  });
  test('reading the whole of process.env fails', async () => {
    const { check } = await packWith({ 'server/index.ts': server('void { ...process.env };') });
    expect(check('env').status).toBe('fail');
  });
  test('tests and web code are not checked', async () => {
    const { check } = await packWith({
      'server/tests/a.test.ts': 'void process.env.WHATEVER;\n',
      'web/register.ts': 'export default { k: process.env.NEXT_PUBLIC_X };\n',
    });
    expect(check('env').status).toBe('pass');
  });
});

describe('pack: against a registry', () => {
  const contractWith = (
    routes: string,
    events = "'clean.item.created': z.object({ id: z.string(), name: z.string() })"
  ) => `import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';
const Item = z.object({ id: z.string(), name: z.string() });
export const contract = defineContract({ module: 'clean', routes: { ${routes} }, events: { ${events} } });
`;
  const baseRoutes = `list: { method: 'GET', path: '/items', response: z.array(Item) },
    create: { method: 'POST', path: '/items', body: z.object({ name: z.string() }), response: Item },`;

  async function publishedV1() {
    const out = await tempDir('stacks-pack-reg-');
    const first = await packWith(
      { 'contract/index.ts': contractWith(baseRoutes) },
      { skipRun: true, out }
    );
    expect(first.result.ok).toBe(true);
    return { out, first };
  }
  const next = (out: string, changes: Record<string, string | null>, version: string) =>
    packWith({ 'module.json': cleanManifest({ version }), ...changes }, { skipRun: true, out });

  test('publishes into the static layout and updates the index', async () => {
    const { out, first } = await publishedV1();
    expect(first.result.published).toMatchObject({ version: '1.0.0' });
    expect(existsSync(join(out, 'modules/clean/1.0.0.json'))).toBe(true);
    expect(existsSync(join(out, 'modules/clean/latest.json'))).toBe(true);
    const index = JSON.parse(await readFile(join(out, 'index.json'), 'utf8'));
    expect(index.modules[0]).toMatchObject({ name: 'clean', latest: '1.0.0', versions: ['1.0.0'] });
  });

  test('nothing is published when a check fails', async () => {
    const out = await tempDir('stacks-pack-reg-');
    const r = await packWith(
      { 'module.json': cleanManifest({ license: 'Custom' }) },
      { skipRun: true, out }
    );
    expect(r.result.ok).toBe(false);
    expect(r.result.published).toBeUndefined();
    expect(existsSync(join(out, 'index.json'))).toBe(false);
  });

  test('packing the same version again is fine; different content under it is not', async () => {
    const { out } = await publishedV1();
    const same = await packWith(
      { 'contract/index.ts': contractWith(baseRoutes) },
      { skipRun: true, out }
    );
    expect(same.check('version').status).toBe('pass');
    const changed = await packWith(
      { 'contract/index.ts': contractWith(baseRoutes), 'README.md': 'changed\n' },
      { skipRun: true, out }
    );
    expect(changed.check('version').status).toBe('fail');
    expect(messages(changed.check('version')).join()).toMatch(
      /already published with different content/
    );
  });

  test('a version that is not greater than the latest fails', async () => {
    const { out } = await publishedV1();
    await mkdir(out, { recursive: true });
    const r = await next(out, { 'contract/index.ts': contractWith(baseRoutes) }, '0.9.0');
    expect(messages(r.check('version')).join()).toMatch(
      /not greater than the latest published version 1\.0\.0/
    );
  });

  test('additions are compatible: routes, optional request fields, response fields', async () => {
    const { out } = await publishedV1();
    const routes = `list: { method: 'GET', path: '/items', query: z.object({ q: z.string().optional() }), response: z.array(Item.extend({ extra: z.string() })) },
    create: { method: 'POST', path: '/items', body: z.object({ name: z.string(), tag: z.string().optional() }), response: Item },
    more: { method: 'GET', path: '/more', response: z.string() },`;
    const r = await next(out, { 'contract/index.ts': contractWith(routes) }, '1.1.0');
    expect(r.check('compat').findings).toEqual([]);
    expect(r.check('compat').status).toBe('pass');
    expect(r.result.published).toBeDefined();
  });

  const breaks = async (routes: string, version: string, pattern: RegExp, events?: string) => {
    const { out } = await publishedV1();
    const r = await next(out, { 'contract/index.ts': contractWith(routes, events) }, version);
    return { r, text: messages(r.check('compat')).join('\n'), ok: pattern };
  };
  const expectBreak = async (routes: string, pattern: RegExp, events?: string) => {
    const { r, text } = await breaks(routes, '1.1.0', pattern, events);
    expect(r.check('compat').status).toBe('fail');
    expect(text).toMatch(pattern);
    expect(r.result.published).toBeUndefined();
  };

  test('a removed route', () =>
    expectBreak(
      `list: { method: 'GET', path: '/items', response: z.array(Item) },`,
      /route create .* was removed/
    ));
  test('a changed method', () =>
    expectBreak(
      `list: { method: 'POST', path: '/items', response: z.array(Item) },\n create: { method: 'POST', path: '/items', body: z.object({ name: z.string() }), response: Item },`,
      /route list: method changed from GET to POST/
    ));
  test('a changed path', () =>
    expectBreak(
      `list: { method: 'GET', path: '/all', response: z.array(Item) },\n create: { method: 'POST', path: '/items', body: z.object({ name: z.string() }), response: Item },`,
      /route list: path changed from \/items to \/all/
    ));
  test('a request field added as required', () =>
    expectBreak(
      `list: { method: 'GET', path: '/items', response: z.array(Item) },\n create: { method: 'POST', path: '/items', body: z.object({ name: z.string(), tag: z.string() }), response: Item },`,
      /create body: .*"tag" was added as required/
    ));
  test('a response field removed', () =>
    expectBreak(
      `list: { method: 'GET', path: '/items', response: z.array(z.object({ id: z.string() })) },\n create: { method: 'POST', path: '/items', body: z.object({ name: z.string() }), response: Item },`,
      /list response: .*"name" was removed/
    ));
  test('a response field retyped', () =>
    expectBreak(
      `list: { method: 'GET', path: '/items', response: z.array(z.object({ id: z.number(), name: z.string() })) },\n create: { method: 'POST', path: '/items', body: z.object({ name: z.string() }), response: Item },`,
      /list response: .*type changed/
    ));
  test('an event removed, and an event payload losing a field', async () => {
    await expectBreak(
      baseRoutes,
      /event clean\.item\.created was removed/,
      `'clean.other': z.string()`
    );
    await expectBreak(
      baseRoutes,
      /event clean\.item\.created payload: .*"name" was removed/,
      `'clean.item.created': z.object({ id: z.string() })`
    );
  });
  test('every incompatibility is listed in one run', async () => {
    const { r } = await breaks(
      `list: { method: 'POST', path: '/all', response: z.string() },`,
      '1.1.0',
      /./
    );
    expect(r.check('compat').findings.length).toBeGreaterThanOrEqual(3);
  });
  test('a major version bump allows breaking changes and lists them as notes', async () => {
    const { r } = await breaks(
      `list: { method: 'GET', path: '/items', response: z.array(Item) },`,
      '2.0.0',
      /./
    );
    expect(r.check('compat').status).toBe('pass');
    expect(r.check('compat').notes.join('\n')).toMatch(/route create/);
    expect(r.result.published).toMatchObject({ version: '2.0.0' });
  });
});

describe('pack: the run step', () => {
  test('a dialect that needs a server is "not run" without its URL, and a failure with --require-all-dialects', async () => {
    const files = cleanFiles();
    const dir = (await packWith({}, { skipRun: true })).dir;
    const { pack } = await import('../../src/cli/pack/index.js');
    const r = await pack({ dir, dialects: ['postgres'], env: {} });
    expect(r.checks.find(c => c.id === 'run:postgres')).toMatchObject({ status: 'not-run' });
    expect(r.ok).toBe(true);
    const strict = await pack({ dir, dialects: ['postgres'], requireAllDialects: true, env: {} });
    expect(strict.checks.find(c => c.id === 'run:postgres')?.status).toBe('fail');
    expect(strict.ok).toBe(false);
    const wrong = await pack({ dir, dialects: ['mysql'], env: {} });
    expect(messages(wrong.checks.find(c => c.id === 'run:mysql')!).join()).toMatch(
      /does not list mysql/
    );
    void files;
    void writeFile;
  });
});
