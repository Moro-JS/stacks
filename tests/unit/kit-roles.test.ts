import { describe, test, expect } from '@jest/globals';
import { collectDefaultRoles, defineRoles, parseManifest } from '../../src/kit/index.js';

describe('defineRoles', () => {
  test('unions layers per role, removes duplicates and sorts', () => {
    expect(
      defineRoles(
        { admin: ['org:read', 'billing:read'], member: ['org:read'] },
        { admin: ['org:manage', 'org:read'], guest: ['page:read'] }
      )
    ).toEqual({
      admin: ['billing:read', 'org:manage', 'org:read'],
      guest: ['page:read'],
      member: ['org:read'],
    });
  });

  test('the result does not depend on layer order', () => {
    const a = { admin: ['b:x', 'a:x'] };
    const b = { admin: ['c:x'], owner: ['*'] };
    expect(defineRoles(a, b)).toEqual(defineRoles(b, a));
  });

  test("'*' collapses the role to ['*']", () => {
    expect(defineRoles({ owner: ['org:read'] }, { owner: ['*', 'org:manage'] })).toEqual({
      owner: ['*'],
    });
    expect(defineRoles({ owner: ['*'] }, { owner: ['org:read'] })).toEqual({ owner: ['*'] });
  });

  test('replace discards what earlier layers granted that role, and only that role', () => {
    const roles = defineRoles(
      { admin: ['org:read', 'org:manage'], member: ['org:read'] },
      { admin: { replace: ['org:read'] } },
      { admin: ['billing:read'] }
    );
    expect(roles).toEqual({ admin: ['billing:read', 'org:read'], member: ['org:read'] });
    expect(defineRoles({ owner: ['*'] }, { owner: { replace: ['org:read'] } })).toEqual({
      owner: ['org:read'],
    });
    expect(defineRoles({ a: ['x:y'] }, { a: { replace: [] } })).toEqual({ a: [] });
  });

  test('no layers gives no roles', () => {
    expect(defineRoles()).toEqual({});
  });

  test.each([
    [[null], 'layer 0 must be an object'],
    [[[]], 'layer 0 must be an object'],
    [[{ Admin: ['a:b'] }], 'role name "Admin" must be lower-case kebab'],
    [[{ admin: 'a:b' }], 'role "admin" must be a list of permission names'],
    [[{ admin: [1] }], 'must be a list of permission names'],
    [[{ admin: { replace: 'a:b' } }], 'replace must be a list of permission names'],
    [[{ ok: ['a:b'] }, { admin: { other: [] } }], 'layer 1, role "admin"'],
  ])('rejects bad input %j', (layers, message) => {
    expect(() => defineRoles(...(layers as never[]))).toThrow(message);
  });
});

describe('collectDefaultRoles', () => {
  const base = {
    version: '1.0.0',
    kind: 'feature',
    description: 'x',
    stacks: '^1.0.0',
    publisher: 'p',
    license: 'MIT',
  };
  const manifest = (name: string, permissions: string[], defaultRoles?: Record<string, string[]>) =>
    parseManifest({ ...base, name, permissions, defaultRoles });

  test('unions every module, sorted and deterministic', () => {
    const a = manifest('aaa', ['org:read', 'org:manage'], {
      member: ['org:read'],
      admin: ['org:manage', 'org:read'],
    });
    const b = manifest('bbb', ['bill:read'], { admin: ['bill:read'], owner: ['*'] });
    const c = manifest('ccc', ['x:y']);
    const expected = {
      admin: ['bill:read', 'org:manage', 'org:read'],
      member: ['org:read'],
      owner: ['*'],
    };
    expect(collectDefaultRoles([a, b, c])).toEqual(expected);
    expect(Object.keys(collectDefaultRoles([c, b, a]))).toEqual(['admin', 'member', 'owner']);
    expect(collectDefaultRoles([c, b, a])).toEqual(expected);
  });

  test("'*' wins within a role; no defaults gives {}", () => {
    const a = manifest('aaa', ['a:b'], { owner: ['a:b'] });
    const b = manifest('bbb', ['c:d'], { owner: ['*'] });
    expect(collectDefaultRoles([a, b])).toEqual({ owner: ['*'] });
    expect(collectDefaultRoles([])).toEqual({});
  });
});
