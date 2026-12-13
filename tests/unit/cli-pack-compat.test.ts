import { describe, expect, test } from '@jest/globals';
import { z } from 'zod';
import { compareContracts, type ContractLike } from '../../src/cli/pack/compat.js';

const route = (r: Record<string, unknown>) => ({ method: 'POST', path: '/x', ...r });
const c = (routes: Record<string, unknown>, events: Record<string, unknown> = {}): ContractLike =>
  ({ routes, events }) as ContractLike;
const diff = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  compareContracts(c({ r: route(before) }), c({ r: route(after) })).join('\n');

describe('compareContracts: requests must still accept what they accepted', () => {
  test('an optional field made required', () => {
    expect(
      diff({ body: z.object({ a: z.string().optional() }) }, { body: z.object({ a: z.string() }) })
    ).toMatch(/field "a" is now required/);
  });
  test('a field removed from a strict schema rejects old callers; a loose one ignores it', () => {
    const before = { body: z.object({ a: z.string(), b: z.string() }) };
    expect(diff(before, { body: z.strictObject({ a: z.string() }) })).toMatch(/"b" was removed/);
    expect(diff(before, { body: z.object({ a: z.string() }) })).toBe('');
  });
  test('a narrower type, enum, length or range', () => {
    expect(
      diff({ body: z.object({ a: z.string() }) }, { body: z.object({ a: z.number() }) })
    ).toMatch(/type changed/);
    expect(
      diff({ body: z.object({ a: z.enum(['x', 'y']) }) }, { body: z.object({ a: z.enum(['x']) }) })
    ).toMatch(/no longer accepts "y"/);
    expect(
      diff(
        { body: z.object({ a: z.string().min(1) }) },
        { body: z.object({ a: z.string().min(3) }) }
      )
    ).toMatch(/minLength changed/);
    expect(
      diff(
        { query: z.object({ n: z.number().max(10) }) },
        { query: z.object({ n: z.number().max(5) }) }
      )
    ).toMatch(/maximum changed/);
  });
  test('widening is fine', () => {
    expect(
      diff({ body: z.object({ a: z.enum(['x']) }) }, { body: z.object({ a: z.enum(['x', 'y']) }) })
    ).toBe('');
    expect(
      diff({ body: z.object({ a: z.string().min(3) }) }, { body: z.object({ a: z.string() }) })
    ).toBe('');
    expect(
      diff({ body: z.object({ a: z.string() }) }, { body: z.object({ a: z.string().nullable() }) })
    ).toBe('');
  });
  test('a body added where there was none: required fields break, optional ones do not', () => {
    expect(diff({}, { body: z.object({ a: z.string() }) })).toMatch(
      /body: .*"a" was added as required/
    );
    expect(diff({}, { body: z.object({ a: z.string().optional() }) })).toBe('');
  });
  test('nested objects and arrays are compared', () => {
    expect(
      diff(
        { body: z.object({ list: z.array(z.object({ a: z.string() })) }) },
        { body: z.object({ list: z.array(z.object({ a: z.string(), b: z.string() })) }) }
      )
    ).toMatch(/list\[\]: field "b" was added as required/);
  });
});

describe('compareContracts: responses and events must only produce what they promised', () => {
  test('a field removed, made optional, retyped or given a new enum value', () => {
    const before = { response: z.object({ a: z.string(), s: z.enum(['x']) }) };
    expect(diff(before, { response: z.object({ s: z.enum(['x']) }) })).toMatch(/"a" was removed/);
    expect(
      diff(before, { response: z.object({ a: z.string().optional(), s: z.enum(['x']) }) })
    ).toMatch(/"a" is now optional/);
    expect(diff(before, { response: z.object({ a: z.number(), s: z.enum(['x']) }) })).toMatch(
      /type changed/
    );
    expect(diff(before, { response: z.object({ a: z.string(), s: z.enum(['x', 'y']) }) })).toMatch(
      /can now be "y"/
    );
  });
  test('added fields and narrower values are fine', () => {
    expect(
      diff(
        { response: z.object({ a: z.string() }) },
        { response: z.object({ a: z.string(), b: z.string() }) }
      )
    ).toBe('');
    expect(
      diff(
        { response: z.object({ s: z.enum(['x', 'y']) }) },
        { response: z.object({ s: z.enum(['x']) }) }
      )
    ).toBe('');
  });
  test('a response dropped altogether', () => {
    expect(diff({ response: z.string() }, {})).toMatch(/response: removed/);
  });
  test('unions: every old variant must still be matched', () => {
    const before = { response: z.union([z.string(), z.number()]) };
    expect(diff(before, { response: z.union([z.string(), z.number(), z.boolean()]) })).toMatch(
      /matched|type/
    );
    expect(diff({ response: z.union([z.string(), z.number()]) }, { response: z.string() })).toBe(
      ''
    );
  });
  test('events: a removed event, and a payload that lost a field', () => {
    const before = c({}, { 'm.a': z.object({ id: z.string(), n: z.number() }), 'm.b': z.string() });
    const after = c({}, { 'm.a': z.object({ id: z.string() }) });
    const text = compareContracts(before, after).join('\n');
    expect(text).toMatch(/event m\.b was removed/);
    expect(text).toMatch(/event m\.a payload: .*"n" was removed/);
  });
});
