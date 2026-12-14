import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { boot, fixtures, get, type Logged } from './support.js';
import { validateOpenApi31 } from './validate.js';

const PORT = 33211;
const DOC = '/api/api-docs/openapi.json';

let stack: Stack;
let doc: any;
const logs: Logged[] = [];

beforeAll(async () => {
  stack = await boot({
    port: PORT,
    logs,
    options: {
      access: 'public',
      title: 'Shop API',
      version: '2.3.4',
      description: 'The shop.',
      servers: [{ url: 'https://shop.example.test', description: 'Production' }],
      moduleTitles: { orders: 'Orders & shipping' },
    },
  });
  doc = (await get(PORT, DOC)).body;
});

afterAll(async () => {
  await stack.close();
});

describe('the document', () => {
  test('is a valid OpenAPI 3.1 document', () => {
    expect(validateOpenApi31(doc)).toEqual([]);
  });

  test('the validator itself catches broken documents', () => {
    const broken = structuredClone(doc);
    broken.openapi = '3.0.3';
    broken.paths['/api/orders/orders/{id}'].patch.parameters.shift();
    broken.paths['/api/orders/orders/{id}'].patch.responses['200'].content[
      'application/json'
    ].schema = {
      $ref: '#/components/schemas/Nope',
    };
    broken.components.schemas.Old = { type: 'string', nullable: true };
    const errors = validateOpenApi31(broken).join('\n');
    expect(errors).toMatch(/3\.1\.x/);
    expect(errors).toMatch(/\{id\} is not declared/);
    expect(errors).toMatch(/Nope does not resolve/);
    expect(errors).toMatch(/nullable/);
  });

  test('carries the info, servers and one tag per module', () => {
    expect(doc.openapi).toBe('3.1.0');
    expect(doc.info).toEqual({ title: 'Shop API', version: '2.3.4', description: 'The shop.' });
    expect(doc.servers).toEqual([{ url: 'https://shop.example.test', description: 'Production' }]);
    expect(doc.tags.map((t: any) => t.name)).toEqual(['notes', 'Orders & shipping']);
    expect(doc.tags[1]['x-module']).toBe('orders');
  });

  test('lists one path item per route, with :id turned into {id}', () => {
    expect(Object.keys(doc.paths).sort()).toEqual([
      '/api/notes',
      '/api/notes/archive',
      '/api/notes/archive/{year}',
      '/api/notes/{noteId}',
      '/api/orders/orders/{id}',
    ]);
  });

  test('leaves out its own routes by default', () => {
    expect(JSON.stringify(Object.keys(doc.paths))).not.toContain('/api/api-docs');
  });

  test('a contract route gets its operation id, parameters, body and response', () => {
    const op = doc.paths['/api/orders/orders/{id}'].patch;
    expect(op.operationId).toBe('orders.updateOrder');
    expect(op.summary).toBe('Update order');
    expect(op.tags).toEqual(['Orders & shipping']);
    expect(op.parameters).toEqual([
      { name: 'id', in: 'path', required: true, schema: { type: 'string', minLength: 1 } },
      {
        name: 'dryRun',
        in: 'query',
        required: false,
        schema: { type: 'string', enum: ['true', 'false'] },
      },
      { name: 'page', in: 'query', required: true, schema: { type: 'integer' } },
    ]);
    expect(op.requestBody.required).toBe(true);
    expect(op.requestBody.content['application/json'].schema).toEqual({
      type: 'object',
      properties: {
        note: { anyOf: [{ type: 'string', minLength: 1, maxLength: 200 }, { type: 'null' }] },
        quantity: { type: 'integer', minimum: 1 },
      },
      required: ['note'],
    });
    const ok = op.responses['200'].content['application/json'].schema;
    expect(ok.allOf[0]).toEqual({ $ref: '#/components/schemas/SuccessEnvelope' });
    expect(ok.allOf[1].properties.data.properties.status).toEqual({
      type: 'string',
      enum: ['open', 'shipped'],
    });
    expect(ok.allOf[1].properties.data.properties.note).toEqual({ type: ['string', 'null'] });
    expect(ok.allOf[1].properties.data.required).toEqual([
      'id',
      'quantity',
      'status',
      'note',
      'createdAt',
    ]);
  });

  test('the response envelope is described once and referenced everywhere', () => {
    expect(Object.keys(doc.components.schemas).slice(0, 3)).toEqual([
      'SuccessEnvelope',
      'ErrorDetail',
      'ErrorEnvelope',
    ]);
    expect(doc.components.schemas.ErrorEnvelope.required).toEqual(['success', 'error', 'code']);
    expect(doc.components.schemas.SuccessEnvelope.properties.success).toEqual({ const: true });
    const op = doc.paths['/api/orders/orders/{id}'].patch;
    expect(op.responses['400']).toEqual({ $ref: '#/components/responses/ValidationFailed' });
    expect(op.responses['500']).toEqual({ $ref: '#/components/responses/InternalError' });
    expect(doc.components.responses.ValidationFailed.content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/ErrorEnvelope',
    });
    // The text of the envelope appears in no operation.
    expect(JSON.stringify(doc.paths)).not.toContain('"error"');
  });

  test('a plain route is listed with method, path and auth only', () => {
    const op = doc.paths['/api/notes'].get;
    expect(op.operationId).toBe('notes.getRoot');
    expect(op.parameters).toBeUndefined();
    expect(op.requestBody).toBeUndefined();
    expect(op.responses['200'].content['application/json'].schema).toEqual({
      $ref: '#/components/schemas/SuccessEnvelope',
    });
    expect(op['x-auth']).toBe('public');
    expect(op.security).toEqual([]);
  });

  test('marks sign-in and the permission on each operation', () => {
    const del = doc.paths['/api/notes/{noteId}'].delete;
    expect(del.operationId).toBe('notes.deleteByNoteId');
    expect(del['x-requires-sign-in']).toBe(true);
    expect(del['x-permission']).toBe('notes:write');
    expect(del.security).toEqual([
      { cookieAuth: ['notes:write'] },
      { bearerAuth: ['notes:write'] },
    ]);
    expect(del.parameters).toEqual([
      { name: 'noteId', in: 'path', required: true, schema: { type: 'string' } },
    ]);
    expect(del.responses['401']).toEqual({ $ref: '#/components/responses/Unauthenticated' });
    expect(del.responses['403']).toEqual({ $ref: '#/components/responses/Forbidden' });
    expect(del.description).toBe('Requires sign-in. Requires the permission `notes:write`.');

    const optional = doc.paths['/api/orders/orders/{id}'].patch;
    expect(optional['x-auth']).toBe('optional');
    expect(optional['x-requires-sign-in']).toBe(false);
    expect(optional['x-permission']).toBeUndefined();
    expect(optional.security.at(-1)).toEqual({});

    expect(doc.paths['/api/notes'].get['x-requires-sign-in']).toBe(false);
  });

  test('describes the cookie session and the bearer token', () => {
    expect(doc.components.securitySchemes).toEqual({
      cookieAuth: {
        type: 'apiKey',
        in: 'cookie',
        name: 'better-auth.session_token',
        description: 'The session cookie set by signing in.',
      },
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        description: 'A session token, for clients that are not a browser.',
      },
    });
  });

  test('a route with an optional parameter gets a path item for each form', () => {
    expect(doc.paths['/api/notes/archive/{year}'].get.operationId).toBe('notes.getArchiveByYear');
    expect(doc.paths['/api/notes/archive'].get.operationId).toBe('notes.getArchiveByYear.2');
    expect(doc.paths['/api/notes/archive'].get.parameters).toBeUndefined();
  });

  test('is served bare, and the enveloped copy carries the same document', async () => {
    const bare = await get(PORT, DOC);
    expect(bare.status).toBe(200);
    expect(bare.body.openapi).toBe('3.1.0');
    expect(bare.body.success).toBeUndefined();
    expect(bare.headers.get('content-type')).toMatch(/application\/json/);
    const wrapped = await get(PORT, '/api/api-docs/document');
    expect(wrapped.body).toEqual({ success: true, data: bare.body });
  });

  test('is built from what is registered, so the table has every module', () => {
    const modules = new Set(stack.capabilities && Object.keys(doc.paths).map(p => p.split('/')[2]));
    expect([...modules].sort()).toEqual(['notes', 'orders']);
    expect(fixtures.ordersModule).toBeDefined();
  });
});

describe('options', () => {
  test('default info and servers', async () => {
    const plain = await boot({ port: PORT + 1 });
    try {
      const { body } = await get(PORT + 1, DOC);
      expect(body.info).toEqual({ title: 'API', version: '1.0.0' });
      expect(body.servers).toEqual([{ url: '/' }]);
      // With no titles given, tags carry the module names.
      expect(body.tags.map((t: any) => t.name)).toEqual(['notes', 'orders']);
    } finally {
      await plain.close();
    }
  });

  test('exclude replaces the default list and matches whole path segments', async () => {
    const run = async (exclude: string[]) => {
      const s = await boot({ port: PORT + 2, options: { exclude } });
      try {
        return Object.keys((await get(PORT + 2, DOC)).body.paths);
      } finally {
        await s.close();
      }
    };
    const some = await run(['/api/notes/archive', '/api/orders/']);
    expect(some).toEqual(['/api/api-docs/document', '/api/notes', '/api/notes/{noteId}']);
    // "/api/note" is not a segment of "/api/notes".
    expect((await run(['/api/note'])).length).toBe(6);
    // A replaced list no longer hides the module's own routes.
    expect(await run([])).toContain('/api/api-docs/document');
  });

  test('refuses invalid options at boot, naming the option', async () => {
    await expect(boot({ port: PORT + 3, options: { exclude: ['api/x'] } })).rejects.toThrow(
      /api-docs.*exclude/s
    );
    await expect(boot({ port: PORT + 3, options: { access: 'nobody' } })).rejects.toThrow(
      /api-docs.*access/s
    );
    await expect(boot({ port: PORT + 3, options: { servers: [{}] } })).rejects.toThrow(
      /api-docs.*servers/s
    );
  });
});
