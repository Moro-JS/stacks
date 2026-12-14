import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { RouteDescription, Stack } from '@morojs/stacks/kit';
import { buildOpenApi, isExcluded, pathForms, type OpenApiSettings } from '../openapi.js';
import { options } from '../options.js';
import { convert } from '../schema.js';
import { boot, fixtures, get, type Logged } from './support.js';
import { validateOpenApi31 } from './validate.js';

const settings: OpenApiSettings = {
  title: 'T',
  version: '1',
  servers: [{ url: '/' }],
  exclude: [],
  moduleTitles: {},
  sessionCookie: 'sid',
};

const route = (over: Partial<RouteDescription>): RouteDescription => ({
  module: 'm',
  method: 'GET',
  path: '/api/m/x',
  auth: 'public',
  ...over,
});

describe('a schema the converter cannot represent', () => {
  const PORT = 33231;
  let stack: Stack;
  const logs: Logged[] = [];
  beforeAll(async () => {
    stack = await boot({
      port: PORT,
      logs,
      options: { access: 'public' },
      modules: [fixtures.awkwardModule, fixtures.pingModule],
    });
  });
  afterAll(async () => {
    await stack.close();
  });

  test('still yields a valid document, with the rest of the schema intact', async () => {
    const { status, body } = await get(PORT, '/api/api-docs/openapi.json');
    expect(status).toBe(200);
    expect(validateOpenApi31(body)).toEqual([]);
    const data =
      body.paths['/api/awkward/report'].get.responses['200'].content['application/json'].schema
        .allOf[1].properties.data;
    expect(data.properties.title).toEqual({ type: 'string' });
    expect(data.properties.generatedAt).toEqual({ 'x-unrepresentable': 'date' });
    expect(data.properties.count).toEqual({ 'x-unrepresentable': 'transform' });
    expect(data.required).toEqual(['title', 'generatedAt', 'count']);
  });

  test('is reported once in the log, naming the operation and the type', () => {
    const warnings = logs.filter(l => l.level === 'warn').map(l => l.message);
    const text = warnings.join('\n');
    expect(text).toContain(
      'OpenAPI: awkward.report.response: a date schema has no JSON Schema form'
    );
    expect(text).toContain(
      'OpenAPI: awkward.report.response: a transform schema has no JSON Schema form'
    );
    expect(warnings.filter(w => w.includes('a date schema'))).toHaveLength(1);
  });
});

describe('convert', () => {
  test('uses 3.1 forms: nullable is a type list', () => {
    const { schema, problems } = convert(z.string().nullable(), 'output', 'x', {});
    expect(schema).toEqual({ type: ['string', 'null'] });
    expect(problems).toEqual([]);
  });

  test('the input side of a transform is documented, the output side is marked', () => {
    const schema = z.string().transform(s => s.length);
    expect(convert(schema, 'input', 'x', {}).schema).toEqual({ type: 'string' });
    expect(convert(schema, 'output', 'x', {}).schema).toEqual({ 'x-unrepresentable': 'transform' });
  });

  test('a recursive schema becomes a component the document can reference', () => {
    const Node: z.ZodType = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    const components: Record<string, any> = {};
    const { schema } = convert(Node, 'output', 'tree.response', components);
    expect(schema).toEqual({ $ref: '#/components/schemas/tree.response_Root' });
    expect(components['tree.response_Root'].properties.children.items).toEqual({
      $ref: '#/components/schemas/tree.response_Root',
    });
  });

  test('shared schemas with an id are hoisted and their references rewritten', () => {
    const Id = z.object({ id: z.string() }).meta({ id: 'Thing' });
    const components: Record<string, any> = {};
    const { schema } = convert(z.object({ a: Id, b: Id }), 'output', 'op.body', components);
    expect(schema.properties).toEqual({
      a: { $ref: '#/components/schemas/op.body_Thing' },
      b: { $ref: '#/components/schemas/op.body_Thing' },
    });
    expect(components['op.body_Thing']).toMatchObject({ type: 'object', required: ['id'] });
  });

  test('an unrepresentable root is marked, never thrown', () => {
    expect(convert(z.date(), 'output', 'x', {})).toMatchObject({
      schema: { 'x-unrepresentable': 'date' },
      problems: ['x: a date schema has no JSON Schema form'],
    });
  });
});

describe('buildOpenApi', () => {
  test('a recursive response yields a document that validates', () => {
    const Node: z.ZodType = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    const { document } = buildOpenApi([route({ name: 'tree', response: Node })], settings);
    expect(validateOpenApi31(document)).toEqual([]);
  });

  test('a params schema that is not an object leaves string path parameters and a problem', () => {
    const { document, problems } = buildOpenApi(
      [route({ path: '/api/m/x/:id', params: z.string() })],
      settings
    );
    expect(validateOpenApi31(document)).toEqual([]);
    expect(problems).toEqual([
      'm.getXById.params: not an object schema; every path parameter is a string',
    ]);
    expect((document.paths as any)['/api/m/x/{id}'].get.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
    ]);
  });

  test('a parameter the path lacks is dropped and reported; a path parameter the schema lacks is a string', () => {
    const { document, problems } = buildOpenApi(
      [route({ path: '/api/m/x/:a', params: z.object({ b: z.string() }) })],
      settings
    );
    expect(validateOpenApi31(document)).toEqual([]);
    expect(problems.join()).toMatch(/"b" is not in the path/);
    expect((document.paths as any)['/api/m/x/{a}'].get.parameters[0].schema).toEqual({
      type: 'string',
    });
  });

  test('a permission on a route that says public still marks it as needing sign-in', () => {
    const { document } = buildOpenApi([route({ permission: 'a:b' })], settings);
    const op = (document.paths as any)['/api/m/x'].get;
    expect(op['x-requires-sign-in']).toBe(true);
    expect(op.security).toEqual([{ cookieAuth: ['a:b'] }, { bearerAuth: ['a:b'] }]);
  });

  test('operation ids stay unique when two routes would share one', () => {
    const { document } = buildOpenApi(
      [route({ name: 'same', path: '/api/m/a' }), route({ name: 'same', path: '/api/m/b' })],
      settings
    );
    const ids = Object.values(document.paths as Record<string, any>).map(p => p.get.operationId);
    expect(ids).toEqual(['m.same', 'm.same.2']);
  });

  test('two modules with the same title are tagged by name', () => {
    const { document } = buildOpenApi(
      [route({ module: 'a', path: '/api/a/x' }), route({ module: 'b', path: '/api/b/x' })],
      { ...settings, moduleTitles: { a: 'Same', b: 'Same' } }
    );
    expect((document.tags as any[]).map(t => t.name)).toEqual(['a', 'b']);
  });

  test("a module's manifest title names its tag, and moduleTitles overrides it", () => {
    const routes = [
      route({ module: 'a', moduleTitle: 'Organizations & teams', path: '/api/a/x' }),
      route({ module: 'b', moduleTitle: 'Billing', path: '/api/b/x' }),
      route({ module: 'c', path: '/api/c/x' }),
    ];
    const tags = (s: OpenApiSettings) =>
      (buildOpenApi(routes, s).document.tags as any[]).map(t => t.name);
    expect(tags(settings)).toEqual(['Organizations & teams', 'Billing', 'c']);
    expect(tags({ ...settings, moduleTitles: { b: 'Plans' } })).toEqual([
      'Organizations & teams',
      'Plans',
      'c',
    ]);
  });

  test('no routes is still a valid document', () => {
    const { document } = buildOpenApi([], settings);
    expect(document.paths).toEqual({});
    expect(validateOpenApi31(document)).toEqual([]);
  });
});

describe('path helpers', () => {
  test('pathForms', () => {
    expect(pathForms('/api/a/:id/b/:n')).toEqual([
      { template: '/api/a/{id}/b/{n}', names: ['id', 'n'] },
    ]);
    expect(pathForms('/api/a/:id?').map(f => f.template)).toEqual(['/api/a/{id}', '/api/a']);
    expect(pathForms('/api/files/*').map(f => f.template)).toEqual(['/api/files/{wildcard}']);
  });

  test("the default exclusion hides the health routes and the module's own", () => {
    const { exclude } = options.parse(undefined);
    const { document } = buildOpenApi(
      [
        route({ module: 'x', path: '/api/health' }),
        route({ module: 'x', path: '/api/health/ready' }),
        route({ module: 'api-docs', path: '/api/api-docs/openapi.json' }),
        route({ module: 'x', path: '/api/healthy' }),
      ],
      { ...settings, exclude }
    );
    expect(Object.keys(document.paths as object)).toEqual(['/api/healthy']);
  });

  test('isExcluded matches whole segments', () => {
    expect(isExcluded('/api/health', ['/api/health'])).toBe(true);
    expect(isExcluded('/api/health/ready', ['/api/health'])).toBe(true);
    expect(isExcluded('/api/healthy', ['/api/health'])).toBe(false);
    expect(isExcluded('/api/a/b', ['/api/a/'])).toBe(true);
  });
});
