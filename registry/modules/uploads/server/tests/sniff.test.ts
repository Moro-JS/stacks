import { describe, expect, test } from 'vitest';
import { matchesDeclaredType } from '../sniff.js';

const bytes = (...values: number[]) => Uint8Array.from(values);
const text = (value: string) => new TextEncoder().encode(value);

const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0);
const PDF = text('%PDF-1.7\n');
const ZIP = bytes(0x50, 0x4b, 0x03, 0x04, 0, 0);
const OLE = bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0);
const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

describe('types with a signature', () => {
  test('a real file passes', () => {
    expect(matchesDeclaredType('image/png', PNG)).toBe(true);
    expect(matchesDeclaredType('image/jpeg', JPEG)).toBe(true);
    expect(matchesDeclaredType('image/gif', text('GIF87a...'))).toBe(true);
    expect(matchesDeclaredType('image/gif', text('GIF89a...'))).toBe(true);
    expect(matchesDeclaredType('image/webp', text('RIFF\0\0\0\0WEBPVP8'))).toBe(true);
    expect(matchesDeclaredType('application/pdf', PDF)).toBe(true);
    expect(matchesDeclaredType('application/zip', ZIP)).toBe(true);
  });

  test('office documents: OOXML and ODF are zip containers, the old formats are OLE', () => {
    expect(matchesDeclaredType(DOCX, ZIP)).toBe(true);
    expect(matchesDeclaredType('application/vnd.oasis.opendocument.text', ZIP)).toBe(true);
    expect(matchesDeclaredType('application/msword', OLE)).toBe(true);
    expect(matchesDeclaredType('application/vnd.ms-excel', OLE)).toBe(true);
    expect(matchesDeclaredType(DOCX, OLE)).toBe(false);
    expect(matchesDeclaredType('application/msword', ZIP)).toBe(false);
  });

  test('another format, a script or nothing at all is a mismatch', () => {
    expect(matchesDeclaredType('image/png', JPEG)).toBe(false);
    expect(matchesDeclaredType('image/png', PDF)).toBe(false);
    expect(matchesDeclaredType('application/pdf', PNG)).toBe(false);
    expect(matchesDeclaredType('image/jpeg', text('<html><script>'))).toBe(false);
    expect(matchesDeclaredType('image/png', new Uint8Array(0))).toBe(false);
    expect(matchesDeclaredType('image/png', PNG.subarray(0, 4))).toBe(false);
  });

  test('a program declared as a document is a mismatch', () => {
    expect(matchesDeclaredType('application/pdf', bytes(0x7f, 0x45, 0x4c, 0x46, 2, 1))).toBe(false);
  });
});

describe('text types', () => {
  test('plain text, CSV and JSON pass', () => {
    expect(matchesDeclaredType('text/plain', text('hello\nworld\n'))).toBe(true);
    expect(matchesDeclaredType('text/csv', text('a,b\n1,2\n'))).toBe(true);
    expect(matchesDeclaredType('application/json', text('{"a":1}'))).toBe(true);
    expect(matchesDeclaredType('text/plain', new Uint8Array(0))).toBe(true);
    // Text that happens to start like a short signature is still text.
    expect(matchesDeclaredType('text/plain', text('BMW and MZ and #!'))).toBe(true);
  });

  test('binary content declared as text is a mismatch', () => {
    expect(matchesDeclaredType('text/plain', PNG)).toBe(false);
    expect(matchesDeclaredType('text/plain', ZIP)).toBe(false);
    expect(matchesDeclaredType('text/csv', PDF)).toBe(false);
    expect(matchesDeclaredType('text/plain', bytes(0x61, 0x00, 0x62))).toBe(false);
    expect(matchesDeclaredType('application/json', bytes(0x7b, 0x00))).toBe(false);
  });
});

describe('everything else', () => {
  test('a type nothing can be said about passes', () => {
    expect(matchesDeclaredType('application/octet-stream', PNG)).toBe(true);
    expect(matchesDeclaredType('application/x-custom', text('anything'))).toBe(true);
    expect(matchesDeclaredType('video/mp4', bytes(0, 0, 0, 0x18))).toBe(true);
  });

  test('only the first bytes are looked at', () => {
    const big = new Uint8Array(20000).fill(0x61);
    big.set(text('plain'), 0);
    big[15000] = 0;
    expect(matchesDeclaredType('text/plain', big)).toBe(true);
  });
});
