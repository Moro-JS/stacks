import { mkdtemp, readFile, rm, symlink, writeFile, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { createStack, type KitLogger, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import storageLocal from '../index.js';
import { createLocalStorage } from '../local-storage.js';

const PORT = 36871;
const SECRET = 'test-secret-with-enough-length';
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | null) => (data ? new TextDecoder().decode(data) : null);

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'storage-local-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

const silent: KitLogger = { debug() {}, info() {}, warn() {}, error() {} };

describe('storage-local capability', () => {
  const fresh = (name: string, now?: () => number) =>
    createLocalStorage({
      dir: join(dir, name),
      secret: SECRET,
      appUrl: 'http://app.test',
      now,
    });

  test('round trip, overwrite and nested keys', async () => {
    const { capability: s } = fresh('basic');
    await s.put('hello.txt', bytes('one'), { contentType: 'text/plain' });
    expect(text(await s.get('hello.txt'))).toBe('one');
    await s.put('hello.txt', bytes('two'), { contentType: 'text/plain' });
    expect(text(await s.get('hello.txt'))).toBe('two');
    await s.put('a/b/c.bin', new Uint8Array([0, 255, 1, 2]));
    expect([...(await s.get('a/b/c.bin'))!]).toEqual([0, 255, 1, 2]);
  });

  test('a missing key is null', async () => {
    const { capability: s } = fresh('missing');
    expect(await s.get('nope')).toBeNull();
    expect(await s.get('a/b/nope')).toBeNull();
  });

  test('leaves no temp files behind and writes under the folder only', async () => {
    const { capability: s } = fresh('tidy');
    await s.put('x', bytes('1'));
    expect(await readdir(join(dir, 'tidy', 'tmp'))).toEqual([]);
  });

  test('the content type is stored and rejected when malformed', async () => {
    const { capability: s, readSigned } = fresh('type');
    await s.put('doc', bytes('<b>'), { contentType: 'text/html' });
    const url = new URL(await s.signedUrl('doc', 60));
    const found = await readSigned(
      url.searchParams.get('key'),
      url.searchParams.get('expires'),
      url.searchParams.get('sig')
    );
    expect(found?.contentType).toBe('text/html');
    await expect(s.put('bad', bytes('x'), { contentType: 'text/plain\r\nX: y' })).rejects.toThrow(
      /content type/
    );
  });

  const bad: [string, string][] = [
    ['empty', ''],
    ['parent segment', '../x'],
    ['parent in the middle', 'a/../../x'],
    ['dot segment', 'a/./b'],
    ['absolute', '/etc/passwd'],
    ['windows drive', 'C:/x'],
    ['backslash', 'a\\b'],
    ['backslash traversal', '..\\x'],
    ['NUL', 'a\0b'],
    ['empty segment', 'a//b'],
    ['trailing slash', 'a/'],
    ['control character', 'a\nb'],
  ];
  test.each(bad)('rejects a key that is %s, before touching the disk', async (_name, key) => {
    const { capability: s } = fresh('escape');
    await expect(s.put(key, bytes('x'))).rejects.toThrow(/invalid key/);
    await expect(s.get(key)).rejects.toThrow(/invalid key/);
    await expect(s.signedUrl(key, 60)).rejects.toThrow(/invalid key/);
    await expect(readdir(join(dir, 'escape'))).rejects.toThrow(); // nothing was created
  });

  test('a symlink inside the folder cannot lead out of it', async () => {
    const { capability: s } = fresh('link');
    await s.put('seed', bytes('x'));
    const outside = join(dir, 'outside.txt');
    await writeFile(outside, 'secret');
    await mkdir(join(dir, 'link', 'objects'), { recursive: true });
    await symlink(outside, join(dir, 'link', 'objects', 'sneaky'));
    expect(await s.get('sneaky')).toBeNull();
  });

  test('signedUrl validates its expiry and builds an absolute URL from APP_URL', async () => {
    const { capability: s } = fresh('url');
    const url = new URL(await s.signedUrl('a b/ü.png', 60));
    expect(url.origin).toBe('http://app.test');
    expect(url.pathname).toBe('/api/storage-local/download');
    expect(url.searchParams.get('key')).toBe('a b/ü.png');
    await expect(s.signedUrl('k', 0)).rejects.toThrow(/expiresInSeconds/);
    await expect(s.signedUrl('k', 1.5)).rejects.toThrow(/expiresInSeconds/);
    await expect(s.signedUrl('k', 99999999)).rejects.toThrow(/expiresInSeconds/);
  });
});

describe('storage-local through a real stack', () => {
  let stack: Stack | undefined;
  let root: string;
  afterEach(async () => {
    await stack?.close();
    stack = undefined;
  });

  async function boot(extra: Record<string, string> = {}) {
    root = await mkdtemp(join(dir, 'stack-'));
    stack = await createStack({
      process: 'api',
      modules: [storageLocal],
      db,
      roles: {},
      logger: silent,
      env: {
        DATABASE_URL: process.env.DATABASE_URL,
        APP_URL: `http://127.0.0.1:${PORT}`,
        STORAGE_LOCAL_DIR: root,
        STORAGE_LOCAL_SECRET: SECRET,
        ...extra,
      },
    });
    await stack.listen(PORT);
    return stack.capabilities.storage!;
  }

  test('a signed URL downloads the raw bytes with the stored type and safe headers', async () => {
    const storage = await boot();
    await storage.put('pics/a.png', new Uint8Array([137, 80, 78, 71]), { contentType: 'image/png' });
    const res = await fetch(await storage.signedUrl('pics/a.png', 60));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('content-disposition')).toMatch(/^inline/);
    expect(res.headers.get('content-security-policy')).toBeNull();
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([137, 80, 78, 71]);
  });

  test('HTML and SVG are served as attachments, never inline', async () => {
    const storage = await boot();
    for (const type of ['text/html', 'image/svg+xml', 'application/javascript']) {
      await storage.put('up/file', bytes('<script>alert(1)</script>'), { contentType: type });
      const res = await fetch(await storage.signedUrl('up/file', 60));
      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain(type);
      expect(res.headers.get('content-disposition')).toMatch(/^attachment/);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
      expect(await res.text()).toBe('<script>alert(1)</script>');
    }
  });

  test('a file survives a restart of the stack', async () => {
    const storage = await boot();
    await storage.put('keep', bytes('kept'));
    await stack!.close();
    stack = await createStack({
      process: 'api',
      modules: [storageLocal],
      db,
      roles: {},
      logger: silent,
      env: {
        DATABASE_URL: process.env.DATABASE_URL,
        APP_URL: `http://127.0.0.1:${PORT}`,
        STORAGE_LOCAL_DIR: root,
        STORAGE_LOCAL_SECRET: SECRET,
      },
    });
    expect(text(await stack.capabilities.storage!.get('keep'))).toBe('kept');
  });

  test('tampered, expired, wrong-secret and missing-object requests are all the same 404', async () => {
    const storage = await boot();
    await storage.put('f', bytes('data'));
    const good = new URL(await storage.signedUrl('f', 60));
    const bodies = new Set<string>();
    const check = async (url: URL | string) => {
      const res = await fetch(url);
      expect(res.status).toBe(404);
      bodies.add(await res.text());
    };

    const badSig = new URL(good);
    badSig.searchParams.set('sig', 'A'.repeat(43));
    await check(badSig);

    const otherKey = new URL(good);
    otherKey.searchParams.set('key', 'g');
    await check(otherKey);

    const later = new URL(good);
    later.searchParams.set('expires', String(Number(good.searchParams.get('expires')) + 1000));
    await check(later);

    const noSig = new URL(good);
    noSig.searchParams.delete('sig');
    await check(noSig);

    const traversal = new URL(good);
    traversal.searchParams.set('key', '../../etc/passwd');
    await check(traversal);

    // Validly signed but the object does not exist.
    await check(await storage.signedUrl('absent', 60));

    // Expired: signed with a clock in the past.
    const past = createLocalStorage({
      dir: root,
      secret: SECRET,
      appUrl: `http://127.0.0.1:${PORT}`,
      now: () => Date.now() - 3600_000,
    });
    await check(await past.capability.signedUrl('f', 60));

    // Signed with another secret.
    const other = createLocalStorage({
      dir: root,
      secret: 'a-completely-different-secret',
      appUrl: `http://127.0.0.1:${PORT}`,
    });
    await check(await other.capability.signedUrl('f', 60));

    expect(bodies.size).toBe(1);
    expect((await fetch(good)).status).toBe(200);
    expect(await readFile(join(root, 'objects', 'f'), 'utf8')).toBe('data');
  });

  test('a short secret is a boot error naming the key', async () => {
    await expect(boot({ STORAGE_LOCAL_SECRET: 'short' })).rejects.toThrow(/STORAGE_LOCAL_SECRET/);
  });
});
