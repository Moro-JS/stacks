import { describe, test, expect } from '@jest/globals';
import { normalizeWebRoutes, parseManifest } from '../../src/kit/index.js';

const base = {
  name: 'tenancy',
  version: '1.0.0',
  kind: 'feature',
  description: 'Organizations.',
  stacks: '^1.0.0',
  publisher: 'morojs',
  license: 'MIT',
};

const problemsOf = (value: unknown, strict = false): string => {
  try {
    parseManifest(value, { strict });
  } catch (err) {
    return (err as Error).message;
  }
  throw new Error('expected parseManifest to throw');
};

describe('title', () => {
  test('is optional, so a 1.0 manifest still loads', () => {
    expect(parseManifest(base).title).toBeUndefined();
  });
  test('accepts a plain one-line name of up to 40 characters', () => {
    expect(parseManifest({ ...base, title: 'Organizations & teams' }).title).toBe(
      'Organizations & teams'
    );
    expect(parseManifest({ ...base, title: 'x'.repeat(40) }).title).toHaveLength(40);
  });
  test('refuses 41 characters, a line break and an empty title', () => {
    expect(problemsOf({ ...base, title: 'x'.repeat(41) })).toContain(
      'title: must be at most 40 characters'
    );
    expect(problemsOf({ ...base, title: 'two\nlines' })).toContain('title: must be one line');
    expect(problemsOf({ ...base, title: '' })).toContain('title');
  });
});

describe('parseManifest', () => {
  test('accepts the full feature example from the spec', () => {
    const m = parseManifest({
      ...base,
      provides: ['tenant'],
      requires: ['db', 'identity', 'events'],
      optional: ['mailer'],
      databases: ['postgres', 'mysql'],
      env: { TENANCY_INVITE_TTL_HOURS: { default: '72', description: 'How long an invite lasts' } },
      permissions: ['org:read', 'org:manage'],
      dependencies: { contract: {}, server: {}, web: {}, host: {} },
      server: { entry: './server/index.ts', tables: './server/tables.ts', runs: ['api', 'worker'] },
      web: { next: { register: './web/register.ts', routes: { '/orgs': './web/pages/orgs.tsx' } } },
    });
    expect(m.name).toBe('tenancy');
    expect(m.server.runs).toEqual(['api', 'worker']);
  });

  test('accepts the provider example with services', () => {
    const m = parseManifest({
      ...base,
      name: 'db-postgres',
      kind: 'provider',
      slot: 'db',
      provides: ['db'],
      env: { DATABASE_URL: { required: true, secret: true } },
      dependencies: { server: { pg: '^8.23.1' } },
      services: {
        postgres: {
          image: 'postgres:17',
          port: 5432,
          env: { POSTGRES_USER: 'app' },
          healthcheck: 'pg_isready -U app',
          publishes: { DATABASE_URL: 'postgres://app:app@{host}:{port}/app' },
        },
      },
    });
    expect(m.slot).toBe('db');
    expect(m.env.DATABASE_URL.required).toBe(true);
  });

  test('applies defaults: empty lists and every process', () => {
    const m = parseManifest(base);
    expect(m.provides).toEqual([]);
    expect(m.requires).toEqual([]);
    expect(m.optional).toEqual([]);
    expect(m.permissions).toEqual([]);
    expect(m.env).toEqual({});
    expect(m.server.runs).toEqual(['api', 'worker', 'realtime']);
  });

  test.each(['Tenancy', 'two_words', '-lead', 'trail-', 'double--dash', '1abc', ''])(
    'rejects name %p',
    name => {
      expect(problemsOf({ ...base, name })).toContain('name');
    }
  );

  test('accepts kebab-case names with digits', () => {
    expect(parseManifest({ ...base, name: 'queue-db2' }).name).toBe('queue-db2');
  });

  test('rejects a non-semver version', () => {
    expect(problemsOf({ ...base, version: '1.0' })).toContain('version');
  });

  test('rejects a kind that is neither feature nor provider', () => {
    expect(problemsOf({ ...base, kind: 'plugin' })).toContain('kind');
  });

  test('providers need a slot that they also provide', () => {
    expect(
      problemsOf({ ...base, name: 'mail-x', kind: 'provider', provides: ['mailer'] })
    ).toContain('providers must declare a slot');
    expect(
      problemsOf({ ...base, name: 'mail-x', kind: 'provider', slot: 'mailer', provides: [] })
    ).toContain('must include the slot "mailer"');
  });

  test('features may not declare a slot', () => {
    expect(problemsOf({ ...base, slot: 'mailer', provides: ['mailer'] })).toContain('slot');
  });

  test.each(['provides', 'requires', 'optional'])('%s only accepts known capability names', key => {
    const message = problemsOf({ ...base, [key]: ['mailer', 'telepathy'] });
    expect(message).toContain(`${key}.1`);
    expect(message).not.toContain(`${key}.0`);
  });

  test('slot only accepts known capability names', () => {
    expect(problemsOf({ ...base, kind: 'provider', slot: 'telepathy' })).toContain('slot');
  });

  test.each(['org', 'Org:read', 'org:', ':read', 'org:read:all', 'org read'])(
    'rejects permission %p',
    permission => {
      expect(problemsOf({ ...base, permissions: [permission] })).toContain('permissions.0');
    }
  );

  test('rejects a capability listed in two of provides/requires/optional', () => {
    expect(problemsOf({ ...base, requires: ['mailer'], optional: ['mailer'] })).toContain(
      '"mailer" is also listed in requires'
    );
  });

  test('rejects lower-case env keys and unknown env entry fields', () => {
    const message = problemsOf({ ...base, env: { lower: {}, GOOD_KEY: { nope: true } } });
    expect(message).toContain('env');
    expect(message).toContain('UPPER_SNAKE_CASE');
  });

  test('rejects unknown processes in server.runs and an empty list', () => {
    expect(problemsOf({ ...base, server: { runs: ['cron'] } })).toContain('server.runs.0');
    expect(problemsOf({ ...base, server: { runs: [] } })).toContain('server.runs');
  });

  test('authoring (strict) rejects unknown top-level fields so typos are not silently ignored', () => {
    expect(problemsOf({ ...base, require: ['db'] }, true)).toContain('require');
  });

  test('reading (the default) ignores unknown keys at every level, and keeps them', () => {
    const m = parseManifest({
      ...base,
      futureKey: { a: 1 },
      env: { A_KEY: { default: 'x', futureEnvKey: true } },
      server: { entry: './server/index.ts', futureServerKey: 1 },
      dependencies: { server: {}, futureDeps: {} },
      web: { next: { register: './web/register.ts', futureWebKey: 1 } },
      services: { redis: { image: 'redis:7', port: 6379, futureServiceKey: 1 } },
    }) as Record<string, any>;
    expect(m.futureKey).toEqual({ a: 1 });
    expect(m.env.A_KEY.futureEnvKey).toBe(true);
    expect(m.server.futureServerKey).toBe(1);
    expect(m.services.redis.futureServiceKey).toBe(1);
    // Known keys are still validated.
    expect(problemsOf({ ...base, futureKey: 1, version: 'nope' })).toContain('version');
  });

  test('the strict reading rejects those same keys at every level', () => {
    expect(problemsOf({ ...base, env: { A_KEY: { futureEnvKey: true } } }, true)).toContain(
      'env.A_KEY'
    );
    expect(problemsOf({ ...base, server: { futureServerKey: 1 } }, true)).toContain('server');
  });

  test('rejects dependencies that are not npm name to range maps', () => {
    expect(problemsOf({ ...base, dependencies: { server: { pg: 8 } } })).toContain(
      'dependencies.server.pg'
    );
  });

  test('reports every problem at once, naming the module', () => {
    const message = problemsOf({
      ...base,
      name: 'Bad_Name',
      version: 'x',
      kind: 'provider',
      requires: ['nope'],
      permissions: ['bad'],
      license: '',
    });
    for (const needle of [
      'Bad_Name',
      '  - name:',
      '  - version:',
      '  - slot:',
      '  - requires.0:',
      '  - permissions.0:',
      '  - license:',
    ]) {
      expect(message).toContain(needle);
    }
  });

  test('a value that is not an object is an error, not a crash', () => {
    expect(problemsOf(null)).toContain('Invalid module manifest');
    expect(problemsOf('module.json')).toContain('Invalid module manifest');
  });
});

describe('web routes', () => {
  const withWeb = (next: unknown) => ({ ...base, web: { next } });

  test('a route is a page string or { page, layout }; the layout defaults to app', () => {
    const m = parseManifest(
      withWeb({
        register: './web/register.ts',
        routes: {
          '/orgs': './web/pages/orgs.tsx',
          '/login': { page: './web/pages/login.tsx', layout: 'auth' },
          '/print': { page: './web/pages/print.tsx', layout: 'bare' },
          '/about': { page: './web/pages/about.tsx' },
        },
      })
    );
    expect(normalizeWebRoutes(m)).toEqual([
      { path: '/about', page: './web/pages/about.tsx', layout: 'app' },
      { path: '/login', page: './web/pages/login.tsx', layout: 'auth' },
      { path: '/orgs', page: './web/pages/orgs.tsx', layout: 'app' },
      { path: '/print', page: './web/pages/print.tsx', layout: 'bare' },
    ]);
  });

  test('normalizeWebRoutes is empty without routes', () => {
    expect(normalizeWebRoutes(parseManifest(base))).toEqual([]);
    expect(normalizeWebRoutes(parseManifest(withWeb({ register: './web/r.ts' })))).toEqual([]);
  });

  test('rejects an unknown layout', () => {
    expect(
      problemsOf(withWeb({ routes: { '/x': { page: './web/x.tsx', layout: 'wide' } } }))
    ).toContain('web.next.routes');
  });

  test('rejects an unknown key in a route object when authoring', () => {
    expect(
      problemsOf(withWeb({ routes: { '/x': { page: './web/x.tsx', title: 'X' } } }), true)
    ).toContain('web.next.routes./x');
  });

  test('rejects a route key that is not a URL path', () => {
    expect(problemsOf(withWeb({ routes: { orgs: './web/orgs.tsx' } }))).toContain(
      'must be a URL path starting with "/"'
    );
  });

  test.each(['web/orgs.tsx', '../orgs.tsx', './server/orgs.tsx', '/abs/web/orgs.tsx', './web/'])(
    'rejects page path %p in both forms',
    page => {
      expect(problemsOf(withWeb({ routes: { '/x': page } }))).toContain('"./web/"');
      expect(problemsOf(withWeb({ routes: { '/x': { page } } }))).toContain('"./web/"');
    }
  );

  test('rejects a register path outside ./web/', () => {
    expect(problemsOf(withWeb({ register: './server/register.ts' }))).toContain(
      'web.next.register'
    );
  });
});

describe('reserved module names', () => {
  test.each(['stack', 'health', 'api'])('rejects the name %p', name => {
    const message = problemsOf({ ...base, name });
    expect(message).toContain(`"${name}" is reserved`);
    expect(message).toContain('/api/stack');
  });

  test('similar names are fine', () => {
    expect(parseManifest({ ...base, name: 'stack-tools' }).name).toBe('stack-tools');
    expect(parseManifest({ ...base, name: 'api-keys' }).name).toBe('api-keys');
  });
});

describe('defaultRoles', () => {
  const perms = ['org:read', 'org:manage'];

  test('accepts roles granting "*" or declared permissions', () => {
    const m = parseManifest({
      ...base,
      permissions: perms,
      defaultRoles: { owner: ['*'], 'team-lead': ['org:read', 'org:manage'], member: ['org:read'] },
    });
    expect(m.defaultRoles?.['team-lead']).toEqual(perms);
    expect(parseManifest(base).defaultRoles).toBeUndefined();
  });

  test.each(['Owner', 'team_lead', '-x', 'x-', '1x', ''])('rejects role name %p', role => {
    expect(
      problemsOf({ ...base, permissions: perms, defaultRoles: { [role]: ['org:read'] } })
    ).toContain('defaultRoles');
  });

  test('rejects a permission the manifest does not declare', () => {
    const message = problemsOf({
      ...base,
      permissions: perms,
      defaultRoles: { admin: ['org:read', 'org:delete'] },
    });
    expect(message).toContain('defaultRoles.admin');
    expect(message).toContain('"org:delete" is not a permission this manifest declares');
  });

  test('defaultRoles without permissions is an error', () => {
    expect(problemsOf({ ...base, defaultRoles: { owner: ['*'] } })).toContain(
      'defaultRoles needs permissions'
    );
  });

  test('may reference platformPermissions; a name in both lists is an error', () => {
    const m = parseManifest({
      ...base,
      permissions: perms,
      platformPermissions: ['jobs:inspect'],
      defaultRoles: { operator: ['jobs:inspect'], admin: ['org:read'] },
    });
    expect(m.platformPermissions).toEqual(['jobs:inspect']);
    expect(parseManifest(base).platformPermissions).toEqual([]);
    expect(
      parseManifest({ ...base, platformPermissions: ['jobs:inspect'], defaultRoles: { a: ['*'] } })
        .name
    ).toBe('tenancy');
    expect(
      problemsOf({ ...base, permissions: ['org:read'], platformPermissions: ['org:read'] })
    ).toContain('"org:read" is also listed in permissions');
    expect(problemsOf({ ...base, platformPermissions: ['Jobs'] })).toContain(
      'platformPermissions.0'
    );
  });

  test('rejects a non-list value', () => {
    expect(
      problemsOf({ ...base, permissions: perms, defaultRoles: { admin: 'org:read' } })
    ).toContain('defaultRoles.admin');
  });
});
