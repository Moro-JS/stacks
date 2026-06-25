import { describe, test, expect } from '@jest/globals';
import { defineStack, isStack, deepMerge } from '../../src/contract/index.js';

describe('deepMerge', () => {
  test('merges nested plain objects', () => {
    const result = deepMerge({ a: { x: 1, y: 2 } }, { a: { y: 9, z: 3 } } as any);
    expect(result).toEqual({ a: { x: 1, y: 9, z: 3 } });
  });

  test('replaces arrays wholesale (no concat)', () => {
    const result = deepMerge({ list: [1, 2, 3] }, { list: [9] } as any);
    expect(result).toEqual({ list: [9] });
  });

  test('ignores undefined source values', () => {
    const result = deepMerge({ a: 1, b: 2 }, { a: undefined, b: 5 } as any);
    expect(result).toEqual({ a: 1, b: 5 });
  });
});

interface DemoOptions {
  name?: string;
  retries?: number;
  nested?: { flag?: boolean };
}
interface DemoConfig {
  name: string;
  retries: number;
  nested: { flag: boolean };
}

const demoStack = defineStack<DemoOptions, DemoConfig>({
  name: 'demo',
  version: '2.0.0',
  description: 'A demo stack',
  jobToBeDone: 'Prove the contract works',
  category: 'core',
  runtimes: ['node'],
  defaults: { name: 'demo', retries: 3, nested: { flag: false } },
  composes: config => [`name=${config.name}`, `retries=${config.retries}`],
  peerDependencies: [{ name: 'demo-dep', version: '>=1.0.0', reason: 'demo' }],
  provides: ['demo-capability'],
  setup: async ({ app, config }) => {
    (app as any).__demoConfig = config;
  },
});

describe('defineStack', () => {
  test('produces a callable, introspectable stack instance', () => {
    const instance = demoStack({ retries: 5 });
    expect(isStack(instance)).toBe(true);
    expect(typeof instance).toBe('function');
    expect(instance.length).toBe(1); // arity 1 so MoroJS app.use runs it as setup
    expect(instance.name).toBe('demo');
    expect(instance.version).toBe('2.0.0');
  });

  test('deep-merges user options over defaults', () => {
    const instance = demoStack({ retries: 5, nested: { flag: true } });
    expect(instance.config).toEqual({ name: 'demo', retries: 5, nested: { flag: true } });
  });

  test('describe() reports config-aware composition + peer deps', () => {
    const d = demoStack({ name: 'custom' }).describe();
    expect(d.name).toBe('demo');
    expect(d.composes).toContain('name=custom');
    expect(d.peerDependencies).toEqual([{ name: 'demo-dep', version: '>=1.0.0', reason: 'demo' }]);
    expect(d.provides).toEqual(['demo-capability']);
    expect(d.runtimes).toEqual(['node']);
  });

  test('running the instance executes setup with resolved config', async () => {
    const instance = demoStack({ name: 'runme' });
    const fakeApp: any = { getRuntimeType: () => 'node' };
    await instance(fakeApp);
    expect(fakeApp.__demoConfig).toEqual({ name: 'runme', retries: 3, nested: { flag: false } });
  });

  test('isStack rejects plain functions', () => {
    expect(isStack(() => {})).toBe(false);
    expect(isStack({})).toBe(false);
  });
});
