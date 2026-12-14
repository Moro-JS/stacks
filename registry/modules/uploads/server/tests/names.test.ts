import { describe, expect, test } from 'vitest';
import {
  MAX_NAME_LENGTH,
  normalizeContentType,
  sanitizeFileName,
  storageKeyFor,
} from '../names.js';

describe('sanitizeFileName', () => {
  test('keeps an ordinary name as it is', () => {
    expect(sanitizeFileName('report 2026.pdf')).toBe('report 2026.pdf');
  });

  test.each([
    ['../../etc/passwd', 'passwd'],
    ['a/b/c.txt', 'c.txt'],
    ['..\\..\\windows\\system32\\evil.dll', 'evil.dll'],
    ['C:\\fakepath\\photo.png', 'photo.png'],
    ['/absolute/path.txt', 'path.txt'],
    ['dir/', 'file'],
    ['..', 'file'],
    ['.', 'file'],
    ['...', 'file'],
    ['.htaccess', 'htaccess'],
    ['name with trailing dots...', 'name with trailing dots'],
    ['  padded  name.txt  ', 'padded name.txt'],
    ['', 'file'],
    ['   ', 'file'],
  ])('path separators and dots: %j -> %j', (raw, expected) => {
    expect(sanitizeFileName(raw)).toBe(expected);
  });

  test('removes control characters and invisible ones', () => {
    expect(sanitizeFileName('a\u0000b\u0007c\u001b[31m.txt')).toBe('abc[31m.txt');
    expect(sanitizeFileName('line\r\nbreak.txt')).toBe('linebreak.txt');
    expect(sanitizeFileName('zero\u200bwidth\ufeff.txt')).toBe('zerowidth.txt');
    expect(sanitizeFileName('\u0000\u0001')).toBe('file');
  });

  test('a right-to-left override cannot disguise the extension', () => {
    expect(sanitizeFileName('invoice\u202Efdp.exe')).toBe('invoicefdp.exe');
  });

  test('replaces what is special in a header or a path', () => {
    expect(sanitizeFileName('a"b\\c.txt')).toBe('c.txt');
    expect(sanitizeFileName('say "hi"; filename=x.txt')).toBe('say _hi_; filename=x.txt');
    expect(sanitizeFileName('a:b*c?d<e>f|g.txt')).toBe('a_b_c_d_e_f_g.txt');
  });

  test('keeps non-ASCII names, normalized', () => {
    expect(sanitizeFileName('履歴書 résumé.pdf')).toBe('履歴書 résumé.pdf');
    // "e" + combining acute becomes the single composed character.
    expect(sanitizeFileName('re\u0301sume\u0301.pdf')).toBe('r\u00e9sum\u00e9.pdf');
    expect(sanitizeFileName('😀 party.png')).toBe('😀 party.png');
  });

  test('cuts a very long name, keeping the extension', () => {
    const long = sanitizeFileName(`${'x'.repeat(500)}.pdf`);
    expect(Array.from(long)).toHaveLength(MAX_NAME_LENGTH);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(Array.from(sanitizeFileName('y'.repeat(900)))).toHaveLength(MAX_NAME_LENGTH);
  });

  test('never cuts a character in half', () => {
    const emoji = sanitizeFileName(`${'😀'.repeat(300)}.png`);
    expect(emoji.endsWith('.png')).toBe(true);
    expect(emoji).not.toMatch(/[\ud800-\udbff](?![\udc00-\udfff])/);
    expect(Array.from(emoji).length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
  });

  test('an enormous "extension" does not keep the name from being cut', () => {
    const name = sanitizeFileName(`a.${'z'.repeat(400)}`);
    expect(Array.from(name).length).toBeLessThanOrEqual(MAX_NAME_LENGTH);
  });

  test('anything that is not a string is the fallback', () => {
    for (const value of [undefined, null, 42, {}, ['a']])
      expect(sanitizeFileName(value)).toBe('file');
  });

  test('the result is safe wherever it is shown', () => {
    const nasty = ['<script>alert(1)</script>.txt', '../../x\u0000.png', 'a\nb"c\\d.txt'];
    for (const raw of nasty) {
      const out = sanitizeFileName(raw);
      expect(out).not.toMatch(/[/\\"<>\u0000-\u001f]/);
      expect(out.length).toBeGreaterThan(0);
    }
  });
});

describe('normalizeContentType', () => {
  test('lower-cases and drops parameters', () => {
    expect(normalizeContentType('Image/PNG')).toBe('image/png');
    expect(normalizeContentType('text/plain; charset=utf-8')).toBe('text/plain');
    expect(normalizeContentType('application/vnd.ms-excel')).toBe('application/vnd.ms-excel');
  });

  test('a missing value is octet-stream', () => {
    expect(normalizeContentType(undefined)).toBe('application/octet-stream');
    expect(normalizeContentType('')).toBe('application/octet-stream');
  });

  test.each([['nonsense'], ['a/b/c'], ['image/'], ['/png'], ['text/pl ain'], ['a/b\r\nx: y'], [5]])(
    'rejects %j',
    value => {
      expect(normalizeContentType(value)).toBeNull();
    }
  );

  test('rejects an absurdly long type', () => {
    expect(normalizeContentType(`text/${'a'.repeat(200)}`)).toBeNull();
  });
});

describe('storageKeyFor', () => {
  test('is made of the id and a known extension, never of a name', () => {
    expect(storageKeyFor('abc-123', 'image/png')).toBe('uploads/abc-123.png');
    expect(storageKeyFor('abc-123', 'application/pdf')).toBe('uploads/abc-123.pdf');
    expect(storageKeyFor('abc-123', 'application/x-unknown')).toBe('uploads/abc-123');
  });
});
