// Runs against a real S3-compatible service (Versity S3 Gateway, the `s3` service in tests/integration/compose.yaml).
// Skipped unless STORAGE_S3_TEST_ENDPOINT is set; see the module's tests for the command.
import { describe, expect, test } from 'vitest';
import { createS3Storage } from '../s3-storage.js';

const endpoint = process.env.STORAGE_S3_TEST_ENDPOINT;
const bytes = (text: string) => new TextEncoder().encode(text);

if (!endpoint) {
  console.warn(
    'storage-s3: live tests skipped. Set STORAGE_S3_TEST_ENDPOINT (docker compose -f tests/integration/compose.yaml up -d --wait s3, then http://127.0.0.1:59000).'
  );
}

describe.skipIf(!endpoint)('storage-s3 against a live S3-compatible service', () => {
  const storage = () =>
    createS3Storage({
      endpoint,
      region: process.env.STORAGE_S3_TEST_REGION ?? 'us-east-1',
      bucket: process.env.STORAGE_S3_TEST_BUCKET ?? 'stacks-test',
      accessKeyId: process.env.STORAGE_S3_TEST_ACCESS_KEY_ID ?? 'stacksminio',
      secretAccessKey: process.env.STORAGE_S3_TEST_SECRET_ACCESS_KEY ?? 'stacksminio-secret',
      forcePathStyle: true,
    });
  const prefix = `run-${process.pid}-${Date.now()}`;

  test('put, get, overwrite and a missing key', async () => {
    const s = storage();
    await s.put(`${prefix}/a.txt`, bytes('one'), { contentType: 'text/plain' });
    expect(new TextDecoder().decode((await s.get(`${prefix}/a.txt`))!)).toBe('one');
    await s.put(`${prefix}/a.txt`, bytes('two'));
    expect(new TextDecoder().decode((await s.get(`${prefix}/a.txt`))!)).toBe('two');
    expect(await s.get(`${prefix}/missing`)).toBeNull();
  });

  test('odd keys and binary bodies survive', async () => {
    const s = storage();
    const body = new Uint8Array(70_000).map((_, i) => i % 251);
    for (const key of [
      `${prefix}/with space.bin`,
      `${prefix}/ü ñ.bin`,
      `${prefix}/it's (1)*!.bin`,
      `${prefix}/a+b=c&d.bin`,
    ]) {
      await s.put(key, body);
      expect([...(await s.get(key))!]).toEqual([...body]);
    }
  });

  test('the presigned URL downloads the object with a plain fetch and has the right content type', async () => {
    const s = storage();
    await s.put(`${prefix}/pre signed.txt`, bytes('via link'), { contentType: 'text/plain' });
    const res = await fetch(await s.signedUrl(`${prefix}/pre signed.txt`, 60));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain');
    expect(await res.text()).toBe('via link');
  });

  test('delete removes the object and a second delete succeeds', async () => {
    const s = storage();
    await s.put(`${prefix}/del.txt`, bytes('x'));
    await s.delete!(`${prefix}/del.txt`);
    expect(await s.get(`${prefix}/del.txt`)).toBeNull();
    await s.delete!(`${prefix}/del.txt`);
    await s.delete!(`${prefix}/never-existed`);
  });

  test('the link carries the download name as the real service answers it', async () => {
    const s = storage();
    await s.put(`${prefix}/3f9a7c`, bytes('named bytes'), {
      contentType: 'application/octet-stream',
    });
    const res = await fetch(
      await s.signedUrl(`${prefix}/3f9a7c`, 60, { downloadName: 'Résumé final.txt' })
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(
      `attachment; filename="R_sum_ final.txt"; filename*=UTF-8''R%C3%A9sum%C3%A9%20final.txt`
    );
    expect(await res.text()).toBe('named bytes');
  });

  test('a presigned URL for a missing key is a 404 and a tampered one is refused', async () => {
    const s = storage();
    expect((await fetch(await s.signedUrl(`${prefix}/never`, 60))).status).toBe(404);
    await s.put(`${prefix}/t.txt`, bytes('x'));
    const url = new URL(await s.signedUrl(`${prefix}/t.txt`, 60));
    url.searchParams.set('X-Amz-Expires', '600000');
    expect((await fetch(url)).status).toBe(403);
  });

  test('the wrong secret is refused with a status and no credentials in the message', async () => {
    const bad = createS3Storage({
      endpoint,
      region: 'us-east-1',
      bucket: process.env.STORAGE_S3_TEST_BUCKET ?? 'stacks-test',
      accessKeyId: 'stacksminio',
      secretAccessKey: 'wrong-secret',
      forcePathStyle: true,
    });
    const error = await bad.get(`${prefix}/a.txt`).then(
      () => null,
      (e: Error) => e
    );
    expect(error?.message).toMatch(/status 403/);
    expect(error?.message).not.toContain('wrong-secret');
  });
});
