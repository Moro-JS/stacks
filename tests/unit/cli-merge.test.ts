import { describe, expect, test } from '@jest/globals';
import { mergeManifest, mergeText } from '../../src/cli/merge.js';

const lines = (...l: string[]): string => `${l.join('\n')}\n`;
const base = lines('a', 'b', 'c', 'd', 'e', 'f', 'g');

describe('mergeText', () => {
  test('changes in different places both survive', () => {
    const r = mergeText(
      base,
      lines('a', 'B', 'c', 'd', 'e', 'f', 'g'),
      lines('a', 'b', 'c', 'd', 'e', 'F', 'g'),
      'm@2'
    );
    expect(r).toEqual({ text: lines('a', 'B', 'c', 'd', 'e', 'F', 'g'), conflicts: 0 });
  });

  test('the same change on both sides is not a conflict', () => {
    const same = lines('a', 'X', 'c', 'd', 'e', 'f', 'g');
    expect(mergeText(base, same, same, 'm@2')).toEqual({ text: same, conflicts: 0 });
  });

  test('different changes to the same line conflict, with markers', () => {
    const r = mergeText(
      base,
      lines('a', 'mine', 'c', 'd', 'e', 'f', 'g'),
      lines('a', 'theirs', 'c', 'd', 'e', 'f', 'g'),
      'm@2'
    );
    expect(r.conflicts).toBe(1);
    expect(r.text).toBe(
      lines(
        'a',
        '<<<<<<< yours',
        'mine',
        '=======',
        'theirs',
        '>>>>>>> m@2',
        'c',
        'd',
        'e',
        'f',
        'g'
      )
    );
  });

  test('insertions and deletions merge when they do not touch', () => {
    const r = mergeText(
      base,
      lines('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'),
      lines('b', 'c', 'd', 'e', 'f', 'g'),
      'm@2'
    );
    expect(r).toEqual({ text: lines('b', 'c', 'd', 'e', 'f', 'g', 'h'), conflicts: 0 });
  });

  test('a delete against an edit of the same line conflicts', () => {
    const r = mergeText(
      base,
      lines('a', 'c', 'd', 'e', 'f', 'g'),
      lines('a', 'B', 'c', 'd', 'e', 'f', 'g'),
      'm@2'
    );
    expect(r.conflicts).toBe(1);
  });

  test('keeps your line endings and a missing final newline', () => {
    const r = mergeText('a\nb\nc\nd', 'a\r\nB\r\nc\r\nd', 'a\nb\nc\nD', 'm@2');
    expect(r.text).toBe('a\r\nB\r\nc\r\nD');
    expect(r.conflicts).toBe(0);
  });

  test('two new files with different content conflict as a whole', () => {
    const r = mergeText('', 'mine\n', 'theirs\n', 'm@2');
    expect(r.text).toBe('<<<<<<< yours\nmine\n=======\ntheirs\n>>>>>>> m@2\n');
  });
});

describe('mergeManifest', () => {
  const b = { name: 'x', version: '1.0.0', description: 'old', env: { A: { default: '1' } } };

  test('takes upstream changes to fields you did not touch and keeps yours', () => {
    const r = mergeManifest(
      b,
      { ...b, description: 'mine' },
      { ...b, version: '1.1.0', env: { A: { default: '1' }, B: { default: '2' } } }
    );
    expect(r.conflicts).toEqual([]);
    expect(r.merged).toEqual({
      name: 'x',
      version: '1.1.0',
      description: 'mine',
      env: { A: { default: '1' }, B: { default: '2' } },
    });
    expect(r.taken).toEqual(expect.arrayContaining(['version', 'env']));
  });

  test('a field changed differently on both sides is a conflict that shows both values', () => {
    const r = mergeManifest(b, { ...b, description: 'mine' }, { ...b, description: 'theirs' });
    expect(r.conflicts).toEqual([{ field: 'description', yours: 'mine', theirs: 'theirs' }]);
    expect(r.merged.description).toBe('mine');
  });

  test('nested keys merge one by one', () => {
    const r = mergeManifest(
      b,
      { ...b, env: { A: { default: '9' } } },
      { ...b, env: { A: { default: '1' }, B: { default: '2' } } }
    );
    expect(r.conflicts).toEqual([]);
    expect(r.merged.env).toEqual({ A: { default: '9' }, B: { default: '2' } });
  });

  test('a key removed upstream and untouched here is removed', () => {
    const r = mergeManifest(b, b, { name: 'x', version: '1.0.0', description: 'old', env: {} });
    expect(r.merged.env).toEqual({});
  });
});
