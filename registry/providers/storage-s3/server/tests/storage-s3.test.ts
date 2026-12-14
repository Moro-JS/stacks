import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { createStack, type KitLogger, type Stack } from '@morojs/stacks/kit';
import * as db from '@stack/db';
import storageS3 from '../index.js';
import { createS3Storage, objectUrl, parseConfig, type S3Config } from '../s3-storage.js';
import { startFakeS3, type FakeS3 } from './fake-s3.js';

const BUCKET = 'test-bucket';
const KEY_ID = 'AKIATESTKEY';
const SECRET = 'test-secret-access-key-0123456789';
const bytes = (text: string) => new TextEncoder().encode(text);
const text = (data: Uint8Array | null) => (data ? new TextDecoder().decode(data) : null);

let s3: FakeS3;
beforeAll(async () => {
  s3 = await startFakeS3({ bucket: BUCKET, accessKeyId: KEY_ID, secretAccessKey: SECRET });
});
afterAll(async () => {
  await s3.close();
});

const config = (extra: Partial<S3Config> = {}): S3Config => ({
  endpoint: s3.url,
  region: 'eu-west-1',
  bucket: BUCKET,
  accessKeyId: KEY_ID,
  secretAccessKey: SECRET,
  forcePathStyle: true,
  ...extra,
});

describe('storage-s3 against an in-process S3 stand-in', () => {
  test('put then get round trips bytes and sends the content type', async () => {
    const storage = createS3Storage(config());
    s3.requests.length = 0;
    await storage.put('docs/a.txt', bytes('hello'), { contentType: 'text/plain' });
    expect(text(await storage.get('docs/a.txt'))).toBe('hello');
    expect(s3.objects.get('docs/a.txt')?.contentType).toBe('text/plain');
    await storage.put('docs/a.txt', bytes('again'));
    expect(text(await storage.get('docs/a.txt'))).toBe('again');
    expect(s3.objects.get('docs/a.txt')?.contentType).toBe('application/octet-stream');
    await storage.put('bin', new Uint8Array([0, 255, 128]));
    expect([...(await storage.get('bin'))!]).toEqual([0, 255, 128]);
  });

  test('requests are path-style with a well-formed SigV4 Authorization header the stand-in verifies', async () => {
    const storage = createS3Storage(config());
    s3.requests.length = 0;
    await storage.put('x/y.txt', bytes('hi'));
    await storage.get('x/y.txt');
    expect(s3.requests.map(r => r.method)).toEqual(['PUT', 'GET']);
    for (const r of s3.requests) {
      expect(r.path).toBe(`/${BUCKET}/x/y.txt`);
      expect(r.headers.host).toBe(new URL(s3.url).host);
      expect(r.headers.authorization).toMatch(
        new RegExp(
          `^AWS4-HMAC-SHA256 Credential=${KEY_ID}/\\d{8}/eu-west-1/s3/aws4_request, SignedHeaders=[a-z0-9;-]*host[a-z0-9;-]*, Signature=[0-9a-f]{64}$`
        )
      );
      expect(r.headers['x-amz-date']).toMatch(/^\d{8}T\d{6}Z$/);
      expect(r.headers.authorization).not.toContain(SECRET);
      expect(r.signatureValid).toBe(true);
    }
    expect(s3.requests[0]!.headers['x-amz-content-sha256']).toMatch(/^[0-9a-f]{64}$/);
  });

  test('a signature made with the wrong secret is refused by the stand-in (the check is real)', async () => {
    const storage = createS3Storage(config({ secretAccessKey: 'a-different-secret' }));
    await expect(storage.get('x/y.txt')).rejects.toThrow(/status 403, SignatureDoesNotMatch/);
  });

  test('a missing key is null; other failures throw without URLs or credentials', async () => {
    const storage = createS3Storage(config());
    expect(await storage.get('not/there')).toBeNull();
    for (const [key, status] of [
      ['denied', '403, AccessDenied'],
      ['boom', '500, InternalError'],
    ] as const) {
      const error = await storage.get(key).then(
        () => null,
        (e: Error) => e
      );
      expect(error?.message).toBe(`storage-s3: get failed with status ${status}`);
    }
    await expect(storage.put('denied', bytes('x'))).rejects.toThrow(/put failed with status 403/);
  });

  test('an unreachable service is an error that carries no URL', async () => {
    const dead = await startFakeS3({
      bucket: BUCKET,
      accessKeyId: KEY_ID,
      secretAccessKey: SECRET,
    });
    const url = dead.url;
    await dead.close();
    const error = await createS3Storage(config({ endpoint: url }))
      .get('k')
      .then(
        () => null,
        (e: Error) => e
      );
    expect(error?.message).toMatch(/^storage-s3: get could not reach the service \(/);
    expect(error?.message).not.toContain(url);
    expect(error?.message).not.toContain(SECRET);
  });

  test('odd but valid keys are encoded and round trip', async () => {
    const storage = createS3Storage(config());
    s3.requests.length = 0;
    for (const key of [
      'with space.txt',
      'ü/ñ.png',
      "it's (1)*!.txt",
      'a+b=c&d?e#f.txt',
      '100%.txt',
    ]) {
      await storage.put(key, bytes(key));
      expect(text(await storage.get(key))).toBe(key);
    }
    expect(s3.requests.length).toBe(10);
    expect(s3.requests.every(r => r.signatureValid)).toBe(true);
  });

  test('keys that could mean something else are rejected before any request', async () => {
    const storage = createS3Storage(config());
    s3.requests.length = 0;
    for (const key of ['', '../x', 'a/../b', '/abs', 'a//b', 'a\\b', 'a\0b', './x', 'a/']) {
      await expect(storage.put(key, bytes('x'))).rejects.toThrow(/invalid key/);
      await expect(storage.get(key)).rejects.toThrow(/invalid key/);
      await expect(storage.signedUrl(key, 60)).rejects.toThrow(/invalid key/);
    }
    expect(s3.requests).toEqual([]);
  });

  test('signedUrl is a presigned GET: query-string signing, credential, expiry, no Authorization needed', async () => {
    const storage = createS3Storage(config());
    await storage.put('share/me.txt', bytes('shared'), { contentType: 'text/plain' });
    const link = new URL(await storage.signedUrl('share/me.txt', 300));
    expect(link.origin).toBe(s3.url);
    expect(link.pathname).toBe(`/${BUCKET}/share/me.txt`);
    expect(link.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(link.searchParams.get('X-Amz-Credential')).toMatch(
      new RegExp(`^${KEY_ID}/\\d{8}/eu-west-1/s3/aws4_request$`)
    );
    expect(link.searchParams.get('X-Amz-Expires')).toBe('300');
    expect(link.searchParams.get('X-Amz-Date')).toMatch(/^\d{8}T\d{6}Z$/);
    expect(link.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(link.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(link.toString()).not.toContain(SECRET);

    s3.requests.length = 0;
    const res = await fetch(link);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('shared');
    expect(s3.requests[0]!.headers.authorization).toBeUndefined();
    expect(s3.requests[0]!.signatureValid).toBe(true);

    // Changing anything under the signature breaks it.
    const tampered = new URL(link);
    tampered.searchParams.set('X-Amz-Expires', '999999');
    expect((await fetch(tampered)).status).toBe(403);
  });

  test('delete removes the object, and deleting a missing key succeeds', async () => {
    const storage = createS3Storage(config());
    await storage.put('del/a.txt', bytes('x'));
    s3.requests.length = 0;
    await storage.delete!('del/a.txt');
    expect(await storage.get('del/a.txt')).toBeNull();
    expect(s3.requests[0]).toMatchObject({
      method: 'DELETE',
      path: `/${BUCKET}/del/a.txt`,
      signatureValid: true,
    });
    await storage.delete!('del/a.txt');
    await storage.delete!('del/never-there');
    await expect(storage.delete!('../x')).rejects.toThrow();
    await expect(storage.delete!('denied')).rejects.toThrow(
      /delete failed with status 403, AccessDenied/
    );
  });

  test('a download name is signed into the link as response-content-disposition', async () => {
    const storage = createS3Storage(config());
    await storage.put('dl/3f9a', bytes('named'), { contentType: 'application/octet-stream' });
    const link = new URL(
      await storage.signedUrl('dl/3f9a', 60, { downloadName: 'Report "Q1"\r\n.pdf' })
    );
    const value = link.searchParams.get('response-content-disposition')!;
    expect(value).toBe(
      `attachment; filename="Report _Q1___.pdf"; filename*=UTF-8''Report%20_Q1___.pdf`
    );
    const res = await fetch(link);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-disposition')).toBe(value);
    // The name is under the signature: another one is refused.
    const other = new URL(link);
    other.searchParams.set('response-content-disposition', 'attachment; filename="evil.exe"');
    expect((await fetch(other)).status).toBe(403);
    // Without a name the link is exactly what it was.
    expect(
      new URL(await storage.signedUrl('dl/3f9a', 60)).searchParams.has(
        'response-content-disposition'
      )
    ).toBe(false);
  });

  test('signedUrl expiry is validated', async () => {
    const storage = createS3Storage(config());
    for (const bad of [0, -1, 1.5, NaN, 604801]) {
      await expect(storage.signedUrl('k', bad)).rejects.toThrow(/expiresInSeconds/);
    }
    expect(new URL(await storage.signedUrl('k', 604800)).searchParams.get('X-Amz-Expires')).toBe(
      '604800'
    );
  });
});

describe('storage-s3 addressing', () => {
  const base = { region: 'eu-west-1', bucket: 'bkt', accessKeyId: 'a', secretAccessKey: 'b' };

  test('virtual-host style puts the bucket in the host', async () => {
    const storage = createS3Storage({
      ...base,
      endpoint: 'http://minio.test:9000',
      forcePathStyle: false,
    });
    const link = new URL(await storage.signedUrl('a/b c.txt', 60));
    expect(link.host).toBe('bkt.minio.test:9000');
    expect(link.pathname).toBe('/a/b%20c.txt');
  });

  test('path style keeps the bucket in the path, including an endpoint prefix', () => {
    expect(
      objectUrl({ ...base, endpoint: 'http://minio.test:9000/', forcePathStyle: true }, 'k')
    ).toBe('http://minio.test:9000/bkt/k');
    expect(objectUrl({ ...base, endpoint: 'https://h.test/s3', forcePathStyle: true }, 'k')).toBe(
      'https://h.test/s3/bkt/k'
    );
  });

  test('with no endpoint the AWS hosts are used', () => {
    expect(objectUrl({ ...base, forcePathStyle: false }, 'k')).toBe(
      'https://bkt.s3.eu-west-1.amazonaws.com/k'
    );
    expect(objectUrl({ ...base, forcePathStyle: true }, 'k')).toBe(
      'https://s3.eu-west-1.amazonaws.com/bkt/k'
    );
  });

  test('parseConfig refuses bad settings and names the key', () => {
    const ok = {
      STORAGE_S3_BUCKET: 'bkt',
      STORAGE_S3_ACCESS_KEY_ID: 'a',
      STORAGE_S3_SECRET_ACCESS_KEY: 'b',
    };
    expect(parseConfig(ok)).toMatchObject({
      region: 'us-east-1',
      endpoint: undefined,
      forcePathStyle: false,
    });
    expect(() => parseConfig({ ...ok, STORAGE_S3_ENDPOINT: 'ftp://x' })).toThrow(
      /STORAGE_S3_ENDPOINT/
    );
    expect(() => parseConfig({ ...ok, STORAGE_S3_ENDPOINT: 'nonsense' })).toThrow(
      /STORAGE_S3_ENDPOINT/
    );
    expect(() => parseConfig({ ...ok, STORAGE_S3_BUCKET: 'a/b' })).toThrow(/STORAGE_S3_BUCKET/);
    expect(() => parseConfig({ ...ok, STORAGE_S3_FORCE_PATH_STYLE: 'maybe' })).toThrow(
      /FORCE_PATH_STYLE/
    );
  });
});

describe('storage-s3 in a stack', () => {
  const silent: KitLogger = { debug() {}, info() {}, warn() {}, error() {} };
  let stack: Stack | undefined;

  test('boots from env and provides storage; a missing bucket is a boot error', async () => {
    const env = {
      DATABASE_URL: process.env.DATABASE_URL,
      STORAGE_S3_ENDPOINT: s3.url,
      STORAGE_S3_REGION: 'eu-west-1',
      STORAGE_S3_BUCKET: BUCKET,
      STORAGE_S3_ACCESS_KEY_ID: KEY_ID,
      STORAGE_S3_SECRET_ACCESS_KEY: SECRET,
      STORAGE_S3_FORCE_PATH_STYLE: 'true',
    };
    stack = await createStack({
      process: 'api',
      modules: [storageS3],
      db,
      roles: {},
      logger: silent,
      env,
    });
    const storage = stack.capabilities.storage!;
    await storage.put('stack/k', bytes('v'));
    expect(text(await storage.get('stack/k'))).toBe('v');
    await stack.close();
    stack = undefined;

    const { STORAGE_S3_BUCKET: _omit, ...without } = env;
    await expect(
      createStack({
        process: 'api',
        modules: [storageS3],
        db,
        roles: {},
        logger: silent,
        env: without,
      })
    ).rejects.toThrow(/STORAGE_S3_BUCKET/);
  });
});
