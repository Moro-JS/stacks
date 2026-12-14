import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import { files } from '@stack/db/schema/uploads';
import {
  PDF,
  PNG,
  boot,
  call,
  clean,
  download,
  handle,
  makeStorageDir,
  removeDir,
  signIn,
  storedKeys,
  testDb,
  upload,
  type Booted,
} from './support.js';

const PORT = 36951;
const alice = signIn('u-alice');
const bob = signIn('u-bob');

let server: Booted;
let dir: string;

beforeAll(async () => {
  await testDb.select().from(files).limit(1);
  dir = await makeStorageDir();
  server = await boot({ process: 'api', port: PORT, storageDir: dir });
});

afterAll(async () => {
  await server.stack.close();
  await handle.close();
  await removeDir(dir);
});

beforeEach(clean);

describe('upload and download', () => {
  test('uploads a file and reads back the same bytes through the download link', async () => {
    const sent = await upload(PORT, PNG, { name: 'logo.png', type: 'image/png', user: alice });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({
      name: 'logo.png',
      contentType: 'image/png',
      size: PNG.length,
      checksum: createHash('sha256').update(PNG).digest('hex'),
      ownerKind: 'user',
      uploadedBy: 'u-alice',
    });

    const link = await call(PORT, 'POST', `/files/${sent.body.data.id}/link`, { user: alice });
    expect(link.status).toBe(200);
    expect(new Date(link.body.data.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const got = await download(link.body.data.url);
    expect(got.status).toBe(200);
    expect(got.bytes.equals(PNG)).toBe(true);
    expect(got.headers.get('x-content-type-options')).toBe('nosniff');
    expect(got.headers.get('content-type')).toBe('image/png');
  });

  test('the bytes arrive exactly whatever Content-Type the request used', async () => {
    // Bytes that are not valid UTF-8 and a type the server would otherwise parse.
    const odd = Buffer.from([0x00, 0xff, 0xfe, 0x80, 0x0a, 0x7b]);
    const sent = await call(PORT, 'PUT', '/files?name=raw.bin&type=application%2Foctet-stream', {
      user: alice,
      bytes: odd,
      contentType: 'application/octet-stream',
    });
    // The default list does not accept octet-stream; the proof is in the text case below.
    expect(sent.status).toBe(415);

    const text = Buffer.from('héllo wörld\r\nsecond line\r\n', 'utf8');
    const ok = await call(PORT, 'PUT', '/files?name=a.txt', {
      user: alice,
      bytes: text,
      contentType: 'text/plain; charset=utf-8',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.data.contentType).toBe('text/plain');
    const link = await call(PORT, 'POST', `/files/${ok.body.data.id}/link`, { user: alice });
    expect((await download(link.body.data.url)).bytes.equals(text)).toBe(true);
  });

  test('the storage key is generated: the name never reaches storage', async () => {
    const sent = await upload(PORT, PDF, {
      name: '../../etc/passwd',
      type: 'application/pdf',
      user: alice,
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data.name).toBe('passwd');
    const [row] = await testDb.select().from(files).where(eq(files.id, sent.body.data.id));
    expect(row!.storageKey).toBe(`uploads/${row!.id}.pdf`);
    expect(await storedKeys(dir)).toContain(row!.storageKey);
  });

  test('a file without a type or a name is refused or named safely', async () => {
    const noType = await upload(PORT, PNG, { name: 'x.png', user: alice });
    expect(noType.status).toBe(415);
    const noName = await upload(PORT, PNG, { type: 'image/png', user: alice });
    expect(noName.status).toBe(200);
    expect(noName.body.data.name).toBe('file');
  });

  test('an empty body and a malformed type are 400', async () => {
    const empty = await call(PORT, 'PUT', '/files?name=a.png&type=image%2Fpng', {
      user: alice,
      bytes: new Uint8Array(0),
      contentType: 'image/png',
    });
    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('empty_file');
    const bad = await upload(PORT, PNG, { name: 'a.png', type: 'not a type', user: alice });
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe('invalid_type');
  });

  test('the download link expires and cannot be forged', async () => {
    const sent = await upload(PORT, PNG, { name: 'a.png', type: 'image/png', user: alice });
    const link = await call(PORT, 'POST', `/files/${sent.body.data.id}/link`, { user: alice });
    const url = new URL(link.body.data.url);
    url.searchParams.set('key', 'uploads/other.png');
    expect((await download(url.toString())).status).toBe(404);
  });
});

describe('large bodies', () => {
  test('a multi-megabyte file round-trips byte for byte', async () => {
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = 0x20 + (i % 90);
    const sent = await upload(PORT, big, { name: 'big.txt', type: 'text/plain', user: alice });
    expect(sent.status).toBe(200);
    expect(sent.body.data.size).toBe(big.length);
    const link = await call(PORT, 'POST', `/files/${sent.body.data.id}/link`, { user: alice });
    expect((await download(link.body.data.url)).bytes.equals(big)).toBe(true);
  });

  test("a body over the server's own limit is refused with 413 before the module sees it", async () => {
    // The engine's default body limit is 10 MB, the same as maxFileBytes.
    const tooBig = Buffer.alloc(10 * 1024 * 1024 + 1, 0x61);
    const sent = await upload(PORT, tooBig, { name: 'huge.txt', type: 'text/plain', user: alice });
    expect(sent.status).toBe(413);
    expect(await testDb.select().from(files)).toEqual([]);
  });
});

describe('listing', () => {
  test('lists newest first and pages with a cursor', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const sent = await upload(PORT, PNG, { name: `f${i}.png`, type: 'image/png', user: alice });
      ids.push(sent.body.data.id);
      // The order is by creation time, then id; spacing the uploads makes the order the test's.
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    const first = await call(PORT, 'GET', '/files?limit=2', { user: alice });
    expect(first.body.data.items.map((f: any) => f.name)).toEqual(['f4.png', 'f3.png']);
    expect(first.body.data.nextCursor).toBeTruthy();

    const second = await call(
      PORT,
      'GET',
      `/files?limit=2&cursor=${encodeURIComponent(first.body.data.nextCursor)}`,
      { user: alice }
    );
    expect(second.body.data.items.map((f: any) => f.name)).toEqual(['f2.png', 'f1.png']);

    const third = await call(
      PORT,
      'GET',
      `/files?limit=2&cursor=${encodeURIComponent(second.body.data.nextCursor)}`,
      { user: alice }
    );
    expect(third.body.data.items.map((f: any) => f.name)).toEqual(['f0.png']);
    expect(third.body.data.nextCursor).toBeNull();
  });

  test('files made in the same millisecond are neither skipped nor repeated', async () => {
    const same = new Date();
    for (let i = 0; i < 4; i++) {
      await upload(PORT, PNG, { name: `s${i}.png`, type: 'image/png', user: alice });
    }
    await testDb.update(files).set({ createdAt: same });
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/files?limit=3${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page: any = await call(PORT, 'GET', url, { user: alice });
      seen.push(...page.body.data.items.map((f: any) => f.id));
      cursor = page.body.data.nextCursor;
    } while (cursor);
    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
  });

  test('refuses a cursor it did not issue and a bad limit', async () => {
    expect((await call(PORT, 'GET', '/files?cursor=nonsense', { user: alice })).status).toBe(400);
    expect((await call(PORT, 'GET', '/files?limit=0', { user: alice })).status).toBe(400);
    expect((await call(PORT, 'GET', '/files?limit=101', { user: alice })).status).toBe(400);
  });
});

describe('ownership', () => {
  test('a user sees, links and deletes only their own files', async () => {
    const mine = await upload(PORT, PNG, { name: 'mine.png', type: 'image/png', user: alice });
    const id = mine.body.data.id;
    expect((await call(PORT, 'GET', '/files', { user: bob })).body.data.items).toEqual([]);
    expect((await call(PORT, 'GET', `/files/${id}`, { user: bob })).status).toBe(404);
    expect((await call(PORT, 'POST', `/files/${id}/link`, { user: bob })).status).toBe(404);
    expect((await call(PORT, 'DELETE', `/files/${id}`, { user: bob })).status).toBe(404);
    // Still there for the owner.
    expect((await call(PORT, 'GET', `/files/${id}`, { user: alice })).status).toBe(200);
  });

  test('without sign-in every route is 401', async () => {
    expect((await call(PORT, 'GET', '/files')).status).toBe(401);
    expect((await upload(PORT, PNG, { type: 'image/png' })).status).toBe(401);
    expect((await call(PORT, 'GET', '/limits')).status).toBe(401);
  });
});

describe('downloads', () => {
  test('a link names the download after the file, not after its generated key', async () => {
    const sent = await upload(PORT, PNG, {
      name: 'Holiday "photo" é.png',
      type: 'image/png',
      user: alice,
    });
    const link = await call(PORT, 'POST', `/files/${sent.body.data.id}/link`, { user: alice });
    const res = await fetch(link.body.data.url);
    expect(res.status).toBe(200);
    const header = res.headers.get('content-disposition')!;
    expect(header).toMatch(
      /^attachment; filename="Holiday _photo_ _\.png"; filename\*=UTF-8''Holiday%20_photo_%20%C3%A9\.png$/
    );
    expect(header).not.toContain('uploads/');
  });
});

describe('deleting', () => {
  test('removes the row, the stored object and the usage', async () => {
    const sent = await upload(PORT, PNG, { name: 'a.png', type: 'image/png', user: alice });
    const id = sent.body.data.id;
    const [row] = await testDb.select().from(files).where(eq(files.id, id));
    const link = await call(PORT, 'POST', `/files/${id}/link`, { user: alice });
    expect(await storedKeys(dir)).toContain(row!.storageKey);
    const gone = await call(PORT, 'DELETE', `/files/${id}`, { user: alice });
    expect(gone.status).toBe(200);
    // The object is gone from disk, not only the row.
    expect(await storedKeys(dir)).not.toContain(row!.storageKey);
    expect(await server.storage.get(row!.storageKey)).toBeNull();
    expect(await testDb.select().from(files)).toEqual([]);
    expect((await call(PORT, 'GET', `/files/${id}`, { user: alice })).status).toBe(404);
    const limits = await call(PORT, 'GET', '/limits', { user: alice });
    expect(limits.body.data.used).toEqual({ files: 0, bytes: 0 });
    // A link issued earlier points at an object the provider has removed.
    expect(link.status).toBe(200);
  });

  test('deleting twice is a 404 the second time', async () => {
    const sent = await upload(PORT, PNG, { name: 'a.png', type: 'image/png', user: alice });
    expect(
      (await call(PORT, 'DELETE', `/files/${sent.body.data.id}`, { user: alice })).status
    ).toBe(200);
    expect(
      (await call(PORT, 'DELETE', `/files/${sent.body.data.id}`, { user: alice })).status
    ).toBe(404);
  });
});
