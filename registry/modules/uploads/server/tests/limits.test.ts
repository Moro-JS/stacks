import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { files, usage } from '@stack/db/schema/uploads';
import {
  PDF,
  PNG,
  ZIP,
  boot,
  call,
  clean,
  handle,
  makeStorageDir,
  removeDir,
  signIn,
  storedKeys,
  testDb,
  upload,
  type Booted,
} from './support.js';

const PORT = 36952;
const alice = signIn('u-alice');
const bob = signIn('u-bob');

let server: Booted;
let dir: string;

beforeAll(async () => {
  await testDb.select().from(files).limit(1);
  dir = await makeStorageDir();
  server = await boot({
    process: 'api',
    port: PORT,
    storageDir: dir,
    config: {
      modules: {
        uploads: {
          maxFileBytes: 200,
          allowedTypes: ['image/*', 'application/pdf', 'text/plain'],
          maxFilesPerOwner: 3,
          maxTotalBytesPerOwner: 400,
          linkTtlSeconds: 60,
        },
      },
    },
  });
  // Deleting is what frees quota; the provider has no `delete` yet, so a stand-in does it.
});

afterAll(async () => {
  await server.stack.close();
  await handle.close();
  await removeDir(dir);
});

beforeEach(clean);

const png = (size: number) => Buffer.concat([PNG, Buffer.alloc(Math.max(0, size - PNG.length), 7)]);

describe('size', () => {
  test('a file at the limit is accepted and one byte over is 413, with nothing stored', async () => {
    const before = await storedKeys(dir);
    const over = await upload(PORT, png(201), { name: 'big.png', type: 'image/png', user: alice });
    expect(over.status).toBe(413);
    expect(over.body.code).toBe('file_too_large');
    expect(await storedKeys(dir)).toEqual(before);
    expect(await testDb.select().from(files)).toEqual([]);

    const exact = await upload(PORT, png(200), { name: 'ok.png', type: 'image/png', user: alice });
    expect(exact.status).toBe(200);
    expect(exact.body.data.size).toBe(200);
  });
});

describe('type', () => {
  test('an exact type and a type/* pattern are accepted, anything else is 415', async () => {
    expect((await upload(PORT, PNG, { type: 'image/png', user: alice })).status).toBe(200);
    expect((await upload(PORT, PDF, { type: 'application/pdf', user: alice })).status).toBe(200);
    const zip = await upload(PORT, ZIP, { type: 'application/zip', user: alice });
    expect(zip.status).toBe(415);
    expect(zip.body.code).toBe('type_not_allowed');
    // `image/*` does not match a lookalike prefix.
    expect((await upload(PORT, PNG, { type: 'imagex/png', user: alice })).status).toBe(415);
  });

  test('the declared type is compared case-insensitively and without parameters', async () => {
    const sent = await upload(PORT, 'plain words', {
      type: 'Text/Plain; charset=UTF-8',
      user: alice,
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data.contentType).toBe('text/plain');
  });
});

describe('content sniffing', () => {
  test('a mismatch between the declared type and the first bytes is refused, nothing stored', async () => {
    const before = await storedKeys(dir);
    // PDF bytes declared as a PNG.
    const wrong = await upload(PORT, PDF, { type: 'image/png', user: alice });
    expect(wrong.status).toBe(415);
    expect(wrong.body.code).toBe('content_mismatch');
    // A script declared as an image.
    const script = await upload(PORT, '<script>alert(1)</script>', {
      type: 'image/png',
      user: alice,
    });
    expect(script.body.code).toBe('content_mismatch');
    // An image declared as text, and text with a NUL byte.
    expect((await upload(PORT, PNG, { type: 'text/plain', user: alice })).body.code).toBe(
      'content_mismatch'
    );
    expect(
      (
        await upload(PORT, Buffer.from([0x68, 0x69, 0x00, 0x01]), {
          type: 'text/plain',
          user: alice,
        })
      ).body.code
    ).toBe('content_mismatch');
    expect(await storedKeys(dir)).toEqual(before);
    expect(await testDb.select().from(files)).toEqual([]);
  });

  test('a genuine file of each recognized kind passes', async () => {
    for (const [bytes, type] of [
      [PNG, 'image/png'],
      [PDF, 'application/pdf'],
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]), 'image/jpeg'],
      [Buffer.from('GIF89a-and-more'), 'image/gif'],
      [
        Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 ')]),
        'image/webp',
      ],
      [Buffer.from('just some text\n'), 'text/plain'],
    ] as const) {
      const sent = await upload(PORT, bytes, { type, user: bob });
      expect(sent.status, type).toBe(200);
      await call(PORT, 'DELETE', `/files/${sent.body.data.id}`, { user: bob });
    }
  });
});

describe('quotas', () => {
  test('the file count limit is per owner and freed by deleting', async () => {
    for (let i = 0; i < 3; i++) {
      expect(
        (await upload(PORT, png(50), { name: `${i}.png`, type: 'image/png', user: alice })).status
      ).toBe(200);
    }
    const before = await storedKeys(dir);
    const fourth = await upload(PORT, png(50), { name: '4.png', type: 'image/png', user: alice });
    expect(fourth.status).toBe(409);
    expect(fourth.body.code).toBe('quota_files');
    expect(await storedKeys(dir)).toEqual(before);

    // Another owner is not affected.
    expect((await upload(PORT, png(50), { type: 'image/png', user: bob })).status).toBe(200);

    const list = await call(PORT, 'GET', '/files', { user: alice });
    await call(PORT, 'DELETE', `/files/${list.body.data.items[0].id}`, { user: alice });
    expect((await upload(PORT, png(50), { type: 'image/png', user: alice })).status).toBe(200);
  });

  test('the total size limit counts every file and is freed by deleting', async () => {
    const a = await upload(PORT, png(150), { type: 'image/png', user: alice });
    expect(a.status).toBe(200);
    expect((await upload(PORT, png(150), { type: 'image/png', user: alice })).status).toBe(200);
    const third = await upload(PORT, png(150), { type: 'image/png', user: alice });
    expect(third.status).toBe(409);
    expect(third.body.code).toBe('quota_bytes');
    // 100 more fits in the 100 left, 101 does not.
    expect((await upload(PORT, png(101), { type: 'image/png', user: alice })).status).toBe(409);
    expect((await upload(PORT, png(100), { type: 'image/png', user: alice })).status).toBe(200);

    await call(PORT, 'DELETE', `/files/${a.body.data.id}`, { user: alice });
    expect((await upload(PORT, png(150), { type: 'image/png', user: alice })).status).toBe(200);
  });

  test('concurrent uploads cannot take more than the limit', async () => {
    const stored = (await storedKeys(dir)).length;
    const results = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        upload(PORT, png(45), { name: `c${i}.png`, type: 'image/png', user: alice })
      )
    );
    const ok = results.filter(r => r.status === 200);
    const refused = results.filter(r => r.status === 409);
    expect(ok).toHaveLength(3);
    expect(refused).toHaveLength(6);
    expect(await testDb.select().from(files)).toHaveLength(3);
    const [held] = await testDb.select().from(usage);
    expect(held).toMatchObject({ fileCount: 3, totalBytes: 135 });
    // Refused uploads stored nothing: exactly the three accepted ones are new.
    expect(await storedKeys(dir)).toHaveLength(stored + 3);
  });
});

describe('what the page shows', () => {
  test('limits reports the options and the owner usage', async () => {
    await upload(PORT, png(80), { type: 'image/png', user: alice });
    const limits = await call(PORT, 'GET', '/limits', { user: alice });
    expect(limits.body.data).toEqual({
      maxFileBytes: 200,
      allowedTypes: ['image/*', 'application/pdf', 'text/plain'],
      maxFiles: 3,
      maxTotalBytes: 400,
      linkTtlSeconds: 60,
      used: { files: 1, bytes: 80 },
    });
  });

  test('a link lives for linkTtlSeconds', async () => {
    const sent = await upload(PORT, png(80), { type: 'image/png', user: alice });
    const link = await call(PORT, 'POST', `/files/${sent.body.data.id}/link`, { user: alice });
    const seconds = (new Date(link.body.data.expiresAt).getTime() - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(55);
    expect(seconds).toBeLessThanOrEqual(61);
    const expires = Number(new URL(link.body.data.url).searchParams.get('expires'));
    expect(expires - Date.now() / 1000).toBeLessThanOrEqual(61);
  });
});
