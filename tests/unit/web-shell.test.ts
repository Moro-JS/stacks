import { describe, test, expect } from '@jest/globals';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createShell,
  defineWebModule,
  hasPermission,
  WebModuleError,
  type ShellSession,
  type WebModuleDefinition,
} from '../../src/web/index.js';

const load = () => Promise.resolve({ default: () => null });
const session = (over: Partial<ShellSession> = {}): ShellSession => ({
  user: { id: 'u1', email: 'a@b.c', name: 'A' },
  org: null,
  permissions: [],
  ...over,
});
const mod = (over: Partial<WebModuleDefinition> & { name: string }) => defineWebModule(over);

describe('defineWebModule', () => {
  test('accepts a full definition and defaults the optional parts', () => {
    const m = mod({
      name: 'tenancy',
      nav: [{ id: 'orgs', label: 'tenancy.nav.orgs', href: '/orgs', icon: 'building', order: 20 }],
      settings: [
        {
          id: 'members',
          label: 'tenancy.settings.members',
          href: '/settings/members',
          scope: 'org',
          permission: 'org:read',
        },
      ],
      fills: [{ slot: 'shell.header', id: 'switcher', component: load }],
      messages: { en: () => Promise.resolve({ default: {} }) },
      signInPath: '/login',
    });
    expect(m.name).toBe('tenancy');
    expect(m.signInPath).toBe('/login');
    expect(mod({ name: 'bare' })).toMatchObject({ nav: [], settings: [], fills: [], messages: {} });
    expect(Object.isFrozen(m)).toBe(true);
  });

  test.each([
    ['a bad module name', { name: 'Not Kebab' }, /module name/],
    [
      'a nav label outside the module namespace',
      { name: 'a', nav: [{ id: 'x', label: 'b.nav.x', href: '/x' }] },
      /must start with "a\."/,
    ],
    [
      'a nav label that is not a key',
      { name: 'a', nav: [{ id: 'x', label: 'Home', href: '/x' }] },
      /message key/,
    ],
    [
      'a relative href',
      { name: 'a', nav: [{ id: 'x', label: 'a.x', href: 'x' }] },
      /href must start/,
    ],
    [
      'a protocol-relative href',
      { name: 'a', nav: [{ id: 'x', label: 'a.x', href: '//evil.test' }] },
      /href must start/,
    ],
    ['a bad id', { name: 'a', nav: [{ id: 'Bad_Id', label: 'a.x', href: '/x' }] }, /kebab-case/],
    [
      'a duplicate nav id',
      {
        name: 'a',
        nav: [
          { id: 'x', label: 'a.x', href: '/x' },
          { id: 'x', label: 'a.y', href: '/y' },
        ],
      },
      /declared twice/,
    ],
    [
      'a bad permission',
      { name: 'a', nav: [{ id: 'x', label: 'a.x', href: '/x', permission: 'admin' }] },
      /resource:action/,
    ],
    [
      'a non-numeric order',
      { name: 'a', nav: [{ id: 'x', label: 'a.x', href: '/x', order: Number.NaN }] },
      /order/,
    ],
    [
      'an unknown settings scope',
      { name: 'a', settings: [{ id: 'x', label: 'a.x', href: '/x', scope: 'team' as 'org' }] },
      /scope/,
    ],
    [
      'a bad slot name',
      { name: 'a', fills: [{ slot: 'Header', id: 'x', component: load }] },
      /slot/,
    ],
    [
      'a fill that is not a lazy import',
      { name: 'a', fills: [{ slot: 'shell.header', id: 'x', component: {} as never }] },
      /lazy import/,
    ],
    [
      'a duplicate fill in one slot',
      {
        name: 'a',
        fills: [
          { slot: 'shell.header', id: 'x', component: load },
          { slot: 'shell.header', id: 'x', component: load },
        ],
      },
      /declared twice/,
    ],
    ['a bad locale', { name: 'a', messages: { 'not a locale': load as never } }, /locale/],
    ['a catalog that is not lazy', { name: 'a', messages: { en: {} as never } }, /lazy import/],
    ['a relative signInPath', { name: 'a', signInPath: 'login' }, /signInPath/],
  ] as [string, WebModuleDefinition, RegExp][])('rejects %s', (_what, def, message) => {
    expect(() => defineWebModule(def)).toThrow(WebModuleError);
    expect(() => defineWebModule(def)).toThrow(message);
  });

  test('the same id may be used in different slots and different lists', () => {
    expect(() =>
      mod({
        name: 'a',
        nav: [{ id: 'x', label: 'a.x', href: '/x' }],
        settings: [{ id: 'x', label: 'a.s', href: '/settings/x', scope: 'user' }],
        fills: [
          { slot: 'shell.header', id: 'x', component: load },
          { slot: 'dashboard.cards', id: 'x', component: load },
        ],
      })
    ).not.toThrow();
  });
});

describe('hasPermission', () => {
  test('no permission is open; an exact or wildcard grant opens one', () => {
    expect(hasPermission(session(), undefined)).toBe(true);
    expect(hasPermission(session(), 'org:read')).toBe(false);
    expect(hasPermission(session({ permissions: ['org:read'] }), 'org:read')).toBe(true);
    expect(hasPermission(session({ permissions: ['org:read'] }), 'org:manage')).toBe(false);
    expect(hasPermission(session({ permissions: ['*'] }), 'anything:at-all')).toBe(true);
  });
});

describe('createShell', () => {
  const alpha = mod({
    name: 'alpha',
    nav: [
      { id: 'b', label: 'alpha.b', href: '/b' },
      { id: 'a', label: 'alpha.a', href: '/a' },
      { id: 'late', label: 'alpha.late', href: '/late', order: 500 },
      { id: 'admin', label: 'alpha.admin', href: '/admin', order: 1, permission: 'alpha:admin' },
    ],
    settings: [
      { id: 'profile', label: 'alpha.profile', href: '/settings/profile', scope: 'user' },
      { id: 'members', label: 'alpha.members', href: '/settings/members', scope: 'org', order: 5 },
      {
        id: 'billing',
        label: 'alpha.billing',
        href: '/settings/billing',
        scope: 'org',
        permission: 'billing:read',
      },
      { id: 'plan', label: 'alpha.plan', href: '/settings/plan', scope: 'auto', order: 50 },
    ],
    fills: [
      { slot: 'shell.header', id: 'z', component: load },
      { slot: 'shell.header', id: 'a', component: load, order: 10 },
      { slot: 'dashboard.cards', id: 'stats', component: load, permission: 'alpha:admin' },
    ],
  });
  const beta = mod({
    name: 'beta',
    nav: [
      { id: 'a', label: 'beta.a', href: '/beta' },
      { id: 'first', label: 'beta.first', href: '/first', order: 1 },
    ],
    settings: [
      { id: 'profile', label: 'beta.profile', href: '/settings/beta', scope: 'user', order: 1 },
    ],
    fills: [{ slot: 'shell.header', id: 'm', component: load }],
  });
  const shell = createShell([beta, alpha]);

  test('nav orders by order, then module name, then id', () => {
    expect(shell.nav(session()).map(i => `${i.module}/${i.id}`)).toEqual([
      'beta/first',
      'alpha/a',
      'alpha/b',
      'beta/a',
      'alpha/late',
    ]);
  });

  test('a permission shows an item only to holders, and "*" holds everything', () => {
    const ids = (s: ShellSession) => shell.nav(s).map(i => i.id);
    expect(ids(session())).not.toContain('admin');
    expect(ids(session({ permissions: ['alpha:admin'] }))[0]).toBe('admin');
    expect(ids(session({ permissions: ['other:thing'] }))).not.toContain('admin');
    expect(ids(session({ permissions: ['*'] }))).toContain('admin');
  });

  test('settings are grouped by scope, and org panels need an organisation', () => {
    const personal = shell.settings(session());
    expect(personal.user.map(p => p.id)).toEqual(['profile', 'plan', 'profile']);
    expect(personal.user.map(p => p.module)).toEqual(['beta', 'alpha', 'alpha']);
    expect(personal.user.every(p => p.scope === 'user')).toBe(true);
    expect(personal.org).toEqual([]);
    const org = session({ org: { id: 'o1', role: 'owner' } });
    expect(shell.settings(org).org.map(p => p.id)).toEqual(['members', 'plan']);
    expect(shell.settings(org).user.map(p => p.id)).toEqual(['profile', 'profile']);
    expect(shell.settings({ ...org, permissions: ['billing:read'] }).org.map(p => p.id)).toEqual([
      'members',
      'plan',
      'billing',
    ]);
    expect(shell.settings({ ...org, permissions: ['*'] }).org.map(p => p.id)).toEqual([
      'members',
      'plan',
      'billing',
    ]);
  });

  test('fills are per slot, ordered, and filtered by permission', () => {
    expect(shell.fills('shell.header', session()).map(f => `${f.module}/${f.id}`)).toEqual([
      'alpha/a',
      'alpha/z',
      'beta/m',
    ]);
    expect(shell.fills('dashboard.cards', session())).toEqual([]);
    expect(shell.fills('dashboard.cards', session({ permissions: ['*'] }))).toHaveLength(1);
    expect(shell.fills('nobody.home', session())).toEqual([]);
  });

  test('signInPath comes from the one module that declares it', () => {
    expect(shell.signInPath()).toBeUndefined();
    const identity = mod({ name: 'auth', signInPath: '/login' });
    expect(createShell([alpha, identity]).signInPath()).toBe('/login');
  });

  test('two modules declaring a signInPath is an error that names both', () => {
    const a = mod({ name: 'auth', signInPath: '/login' });
    const b = mod({ name: 'sso', signInPath: '/sso' });
    expect(() => createShell([a, b])).toThrow(/"auth" and "sso" both declare a signInPath/);
  });

  test('a module registered twice is an error', () => {
    expect(() => createShell([alpha, alpha])).toThrow(/registered twice/);
  });

  test('visibleMessages drops text only hidden items use', () => {
    const all = {
      'alpha.admin': 'Admin',
      'alpha.a': 'A',
      'alpha.billing': 'Billing',
      'other.key': 'x',
    };
    expect(shell.visibleMessages(all, session())).toEqual({ 'alpha.a': 'A', 'other.key': 'x' });
    expect(Object.keys(shell.visibleMessages(all, session({ permissions: ['*'] })))).toHaveLength(
      4
    );
  });

  test('an empty shell is valid', () => {
    const empty = createShell([]);
    expect(empty.nav(session())).toEqual([]);
    expect(empty.settings(session())).toEqual({ user: [], org: [] });
    expect(empty.signInPath()).toBeUndefined();
  });
});

// A dependency tree can put two copies of the runtime in one process. They are loaded here from
// two physical folders, as a package manager would lay them out, in a child process (the React
// bindings are compiled JSX, which this suite does not transform).
describe('two copies of the server bindings', () => {
  test('share the registered factory, and keep per-request values out of the registry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-shell-copies-'));
    try {
      const repo = fileURLToPath(new URL('../..', import.meta.url));
      symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'));
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      for (const copy of ['a', 'b'])
        cpSync(join(repo, 'dist/web'), join(dir, copy), { recursive: true });
      const script = `
        import { createShell } from './a/index.js';
        const a = await import('./a/react/server.js');
        const b = await import('./b/react/server.js');
        if (a.getShellState === b.getShellState) throw new Error('not two copies');
        const shell = createShell([]);
        let calls = 0;
        // Registered through copy a, used through copy b.
        a.registerShellState(() => ({
          shell,
          session: async () => ({ user: null, org: null, permissions: ['n' + ++calls] }),
          messages: async () => ({}),
          client: async () => ({ baseUrl: 'x', headers: { get: () => null } }),
        }));
        const first = await b.getSession();
        if (first.permissions[0] !== 'n1') throw new Error('copy b did not use the factory');
        // Outside a request render nothing is memoised, so a second call is a fresh read.
        const second = await b.getSession();
        if (second.permissions[0] === first.permissions[0]) throw new Error('a session was cached across calls');
        if (b.getShell() !== shell) throw new Error('copy b has another shell');
        // Late registration: a helper called first waits for it instead of failing.
        console.log('ok');
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(out.trim()).toBe('ok');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a helper called before registration waits for it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'web-shell-late-'));
    try {
      const repo = fileURLToPath(new URL('../..', import.meta.url));
      symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'));
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      cpSync(join(repo, 'dist/web'), join(dir, 'web'), { recursive: true });
      const script = `
        import { createShell } from './web/index.js';
        const s = await import('./web/react/server.js');
        const pending = s.getSession();
        setTimeout(() => s.registerShellState(() => ({
          shell: createShell([]),
          session: async () => ({ user: null, org: null, permissions: ['late'] }),
          messages: async () => ({}),
          client: async () => ({ baseUrl: 'x', headers: { get: () => null } }),
        })), 50);
        console.log((await pending).permissions[0]);
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        encoding: 'utf8',
      });
      expect(out.trim()).toBe('late');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('serverClientOptions and a 401', () => {
  const run = (signInPath: string | null, callback: boolean): string => {
    const dir = mkdtempSync(join(tmpdir(), 'web-shell-401-'));
    try {
      const repo = fileURLToPath(new URL('../..', import.meta.url));
      symlinkSync(join(repo, 'node_modules'), join(dir, 'node_modules'));
      writeFileSync(join(dir, 'package.json'), '{"type":"module"}');
      cpSync(join(repo, 'dist/web'), join(dir, 'web'), { recursive: true });
      const script = `
        import { createShell, defineWebModule } from './web/index.js';
        const s = await import('./web/react/server.js');
        const modules = ${signInPath ? `[defineWebModule({ name: 'id', signInPath: '${signInPath}' })]` : '[]'};
        const calls = [];
        const answers = { '/a': 401, '/b': 403, '/c': 200 };
        s.registerShellState(() => ({
          shell: createShell(modules),
          session: async () => ({ user: null, org: null, permissions: [] }),
          messages: async () => ({}),
          client: async () => ({
            baseUrl: 'x',
            headers: { get: () => null },
            fetch: async url => new Response('{"success":false}', { status: answers[url] }),
          }),
          ${callback ? 'onUnauthorized: async p => { calls.push(p); throw new Error("redirect"); },' : ''}
        }));
        const o = await s.serverClientOptions();
        const out = [];
        for (const path of ['/a', '/b', '/c']) {
          const res = await o.fetch(path);
          try { await res.text(); out.push(res.status + ':read'); } catch (e) { out.push(res.status + ':' + e.message); }
        }
        console.log(out.join(',') + '|' + calls.join(','));
      `;
      return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir,
        encoding: 'utf8',
      }).trim();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  test('a 401 raises the project callback when reading the body; other statuses pass through', () => {
    expect(run('/signin', true)).toBe('401:redirect,403:read,200:read|/signin');
  });

  test('without a sign-in path, or without a callback, a 401 is left alone', () => {
    expect(run(null, true)).toBe('401:read,403:read,200:read|');
    expect(run('/signin', false)).toBe('401:read,403:read,200:read|');
  });
});
