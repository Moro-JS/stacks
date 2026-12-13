import { describe, test, expect } from '@jest/globals';
import { parseManifest } from '../../src/kit/index.js';
import { hashContent, payloadIntegrity } from '../../src/cli/hash.js';

const manifest = parseManifest({
  name: 'demo',
  version: '1.0.0',
  kind: 'feature',
  description: 'Demo.',
  stacks: '^1.0.0',
  publisher: 'test',
  license: 'MIT',
});

describe('hashContent', () => {
  test('has the sha256-<base64> shape and is stable', () => {
    expect(hashContent('hello\n')).toMatch(/^sha256-[A-Za-z0-9+/]{43}=$/);
    expect(hashContent('hello\n')).toBe(hashContent('hello\n'));
    expect(hashContent('a')).not.toBe(hashContent('b'));
  });

  test('CRLF and LF hash the same', () => {
    expect(hashContent('a\r\nb\r\n')).toBe(hashContent('a\nb\n'));
  });
});

describe('payloadIntegrity', () => {
  const files = [
    { path: 'a.ts', sha256: hashContent('a') },
    { path: 'b/c.ts', sha256: hashContent('c') },
  ];

  test('does not depend on file order', () => {
    expect(payloadIntegrity(manifest, files)).toBe(
      payloadIntegrity(manifest, [...files].reverse())
    );
  });

  test('does not depend on manifest key order', () => {
    const reordered = Object.fromEntries(Object.entries(manifest).reverse()) as typeof manifest;
    expect(payloadIntegrity(reordered, files)).toBe(payloadIntegrity(manifest, files));
  });

  test('changes with the manifest, a file hash or a path', () => {
    const base = payloadIntegrity(manifest, files);
    expect(payloadIntegrity({ ...manifest, version: '1.0.1' }, files)).not.toBe(base);
    expect(
      payloadIntegrity(manifest, [{ ...files[0], sha256: hashContent('x') }, files[1]])
    ).not.toBe(base);
    expect(payloadIntegrity(manifest, [{ ...files[0], path: 'z.ts' }, files[1]])).not.toBe(base);
  });
});
