// The reference page's view model, fed with documents the server really builds.
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import type { RouteDescription } from '@morojs/stacks/kit';
import { buildReference, schemaRows, typeLabel } from '../../contract/index.js';
import { buildOpenApi } from '../openapi.js';
import { Order, ordersContract } from './support.js';

const settings = {
  title: 'Shop API',
  version: '2',
  servers: [{ url: '/' }],
  exclude: [],
  moduleTitles: { orders: 'Orders & shipping' },
  sessionCookie: 'sid',
};

const contractRoute = (): RouteDescription => ({
  ...ordersContract.routes.updateOrder,
  module: 'orders',
  path: '/api/orders/orders/:id',
  name: 'updateOrder',
  auth: 'optional',
  permission: 'orders:write',
});

const reference = (routes: RouteDescription[]) =>
  buildReference(buildOpenApi(routes, settings).document);

describe('buildReference', () => {
  test('groups operations under their module and keeps the tag title', () => {
    const view = reference([
      contractRoute(),
      { module: 'notes', method: 'GET', path: '/api/notes', auth: 'public' },
    ]);
    expect(view.title).toBe('Shop API');
    expect(view.operationCount).toBe(2);
    expect(view.modules.map(m => [m.id, m.title, m.operations.length])).toEqual([
      ['orders', 'Orders & shipping', 1],
      ['notes', 'notes', 1],
    ]);
  });

  test('an operation carries method, path, what it needs, parameters, body and response', () => {
    const [op] = reference([contractRoute()]).modules[0].operations;
    expect(op).toMatchObject({
      id: 'orders.updateOrder',
      method: 'PATCH',
      path: '/api/orders/orders/{id}',
      summary: 'Update order',
      auth: 'required',
      permission: 'orders:write',
    });
    expect(op.parameters.map(p => [p.name, p.in, p.type, p.required])).toEqual([
      ['id', 'path', 'string', true],
      ['dryRun', 'query', 'enum "true" | "false"', false],
      ['page', 'query', 'integer', true],
    ]);
    expect(op.parameters[0].notes).toEqual(['min length 1']);
    expect(op.body).toEqual([
      {
        name: 'note',
        depth: 0,
        type: 'string | null',
        required: true,
        notes: [],
        description: undefined,
      },
      {
        name: 'quantity',
        depth: 0,
        type: 'integer',
        required: false,
        notes: ['min 1'],
        description: undefined,
      },
    ]);
    expect(op.response?.map(r => [r.name, r.type, r.required])).toEqual([
      ['id', 'string', true],
      ['quantity', 'integer', true],
      ['status', 'enum "open" | "shipped"', true],
      ['note', 'string | null', true],
      ['createdAt', 'string', true],
    ]);
  });

  test('a plain route has no parameters, body or response to show', () => {
    const [op] = reference([{ module: 'notes', method: 'GET', path: '/api/notes', auth: 'public' }])
      .modules[0].operations;
    expect(op).toMatchObject({ auth: 'public', parameters: [], body: null, response: null });
    expect(op.permission).toBeUndefined();
  });

  test('nested objects and arrays of objects become indented rows', () => {
    const Line = z.object({ sku: z.string(), qty: z.number() });
    const Cart = z.object({
      owner: z.object({ id: z.string(), tags: z.array(z.string()) }),
      lines: z.array(Line),
    });
    const [op] = reference([
      {
        module: 'c',
        method: 'GET',
        path: '/api/c/cart',
        auth: 'public',
        name: 'cart',
        response: Cart,
      },
    ]).modules[0].operations;
    expect(op.response?.map(r => `${'  '.repeat(r.depth)}${r.name}: ${r.type}`)).toEqual([
      'owner: object',
      '  id: string',
      '  tags: array of string',
      'lines: array of object',
      '  sku: string',
      '  qty: number',
    ]);
  });

  test('a recursive schema stops at the reference instead of looping', () => {
    const Node: z.ZodType = z.object({
      name: z.string(),
      get children() {
        return z.array(Node);
      },
    });
    const [op] = reference([
      {
        module: 'c',
        method: 'GET',
        path: '/api/c/tree',
        auth: 'public',
        name: 'tree',
        response: Node,
      },
    ]).modules[0].operations;
    expect(op.response?.map(r => [r.name, r.depth, r.type])).toEqual([
      ['name', 0, 'string'],
      ['children', 0, 'array of recursive'],
    ]);
  });

  test('marks a part that has no JSON Schema form', () => {
    const [op] = reference([
      {
        module: 'c',
        method: 'GET',
        path: '/api/c/r',
        auth: 'public',
        name: 'r',
        response: z.object({ at: z.date() }),
      },
    ]).modules[0].operations;
    expect(op.response).toEqual([
      expect.objectContaining({ name: 'at', type: 'not representable (date)' }),
    ]);
  });

  test('a body that is not an object is one row', () => {
    expect(schemaRows({ type: 'array', items: { type: 'string' } }, {})).toEqual([
      {
        name: '(value)',
        depth: 0,
        type: 'array of string',
        required: true,
        notes: [],
        description: undefined,
      },
    ]);
    expect(typeLabel({ type: 'string', format: 'email' }, {})).toBe('string (email)');
  });

  test('copes with a document it did not make', () => {
    expect(buildReference(null)).toMatchObject({ title: 'API', modules: [], operationCount: 0 });
    expect(
      buildReference({ paths: { '/x': { get: { responses: {} } } } }).modules[0].operations
    ).toHaveLength(1);
    expect(Order).toBeDefined();
  });
});
