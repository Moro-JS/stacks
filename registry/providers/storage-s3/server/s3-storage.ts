import { createHash } from 'node:crypto';
import { AwsClient } from 'aws4fetch';
import { contentDisposition, type StorageCapability } from '@morojs/stacks/kit';
import { assertValidKey } from './keys.js';

export const MAX_EXPIRES_SECONDS = 7 * 24 * 60 * 60;
const REQUEST_TIMEOUT_MS = 30_000;

export interface S3Config {
  /** Service URL; left out for AWS S3. */
  endpoint?: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle: boolean;
}

/** S3 is strict about what an object key looks like in a path: encode everything but `/`. */
const encodeKey = (key: string): string =>
  key
    .split('/')
    .map(part =>
      encodeURIComponent(part).replace(
        /[!'()*]/g,
        c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
      )
    )
    .join('/');

/** The URL an object lives at; no signature in it. */
export function objectUrl(config: S3Config, key: string): string {
  const path = encodeKey(key);
  if (!config.endpoint) {
    return config.forcePathStyle
      ? `https://s3.${config.region}.amazonaws.com/${config.bucket}/${path}`
      : `https://${config.bucket}.s3.${config.region}.amazonaws.com/${path}`;
  }
  const base = new URL(config.endpoint);
  const prefix = base.pathname.replace(/\/+$/, '');
  if (config.forcePathStyle) return `${base.origin}${prefix}/${config.bucket}/${path}`;
  return `${base.protocol}//${config.bucket}.${base.host}${prefix}/${path}`;
}

/** Checks the configuration at boot; throws a message naming the env key at fault. */
export function parseConfig(env: Readonly<Record<string, string | undefined>>): S3Config {
  const endpoint = env.STORAGE_S3_ENDPOINT?.trim() || undefined;
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new Error('storage-s3: STORAGE_S3_ENDPOINT must be an http(s) URL');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error('storage-s3: STORAGE_S3_ENDPOINT must be an http(s) URL');
    }
    if (url.search || url.hash || url.username || url.password) {
      throw new Error(
        'storage-s3: STORAGE_S3_ENDPOINT must not carry a query, fragment or credentials'
      );
    }
  }
  const bucket = env.STORAGE_S3_BUCKET ?? '';
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{1,61}[a-zA-Z0-9]$/.test(bucket)) {
    throw new Error('storage-s3: STORAGE_S3_BUCKET is not a valid bucket name');
  }
  const flag = (env.STORAGE_S3_FORCE_PATH_STYLE ?? 'false').trim().toLowerCase();
  if (!['true', 'false', '1', '0'].includes(flag)) {
    throw new Error('storage-s3: STORAGE_S3_FORCE_PATH_STYLE must be true or false');
  }
  return {
    endpoint,
    region: env.STORAGE_S3_REGION || 'us-east-1',
    bucket,
    accessKeyId: env.STORAGE_S3_ACCESS_KEY_ID!,
    secretAccessKey: env.STORAGE_S3_SECRET_ACCESS_KEY!,
    forcePathStyle: flag === 'true' || flag === '1',
  };
}

/** The S3 error code from an XML error body, if there is one; the body is never logged whole. */
async function errorCode(res: Response): Promise<string> {
  try {
    const match = /<Code>([A-Za-z0-9]{1,64})<\/Code>/.exec(await res.text());
    return match ? `, ${match[1]}` : '';
  } catch {
    return '';
  }
}

export function createS3Storage(config: S3Config): StorageCapability {
  const client = new AwsClient({
    accessKeyId: config.accessKeyId,
    secretAccessKey: config.secretAccessKey,
    service: 's3',
    region: config.region,
    retries: 2,
  });

  // Errors name the operation and the status only: a URL or header could carry credentials.
  async function send(operation: string, url: string, init: RequestInit): Promise<Response> {
    try {
      return await client.fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
    } catch (error) {
      const cause = (error as { cause?: { code?: unknown } }).cause;
      const code = typeof cause?.code === 'string' ? cause.code : (error as Error).name;
      throw new Error(`storage-s3: ${operation} could not reach the service (${code})`);
    }
  }

  return {
    async put(key, body, options) {
      assertValidKey(key);
      const res = await send('put', objectUrl(config, key), {
        method: 'PUT',
        headers: {
          'Content-Type': options?.contentType ?? 'application/octet-stream',
          'X-Amz-Content-Sha256': createHash('sha256').update(body).digest('hex'),
        },
        body: body as BodyInit,
      });
      if (!res.ok)
        throw new Error(`storage-s3: put failed with status ${res.status}${await errorCode(res)}`);
      await res.arrayBuffer();
    },

    async get(key) {
      assertValidKey(key);
      const res = await send('get', objectUrl(config, key), { method: 'GET' });
      if (res.status === 404) {
        await res.arrayBuffer();
        return null;
      }
      if (!res.ok)
        throw new Error(`storage-s3: get failed with status ${res.status}${await errorCode(res)}`);
      return new Uint8Array(await res.arrayBuffer());
    },

    async signedUrl(key, expiresInSeconds, signOptions) {
      assertValidKey(key);
      if (
        !Number.isInteger(expiresInSeconds) ||
        expiresInSeconds < 1 ||
        expiresInSeconds > MAX_EXPIRES_SECONDS
      ) {
        throw new Error(
          `storage-s3: expiresInSeconds must be a whole number from 1 to ${MAX_EXPIRES_SECONDS}`
        );
      }
      const url = new URL(objectUrl(config, key));
      url.searchParams.set('X-Amz-Expires', String(expiresInSeconds));
      // Signed into the URL, so the service answers with this header and a cross-origin link
      // saves under the file's own name (the `download` attribute is ignored across origins).
      if (signOptions?.downloadName !== undefined) {
        url.searchParams.set(
          'response-content-disposition',
          contentDisposition('attachment', signOptions.downloadName)
        );
      }
      const signed = await client.sign(url.toString(), { method: 'GET', aws: { signQuery: true } });
      return signed.url;
    },

    // DeleteObject answers 204 whether or not the key existed; a 404 is the same outcome.
    async delete(key) {
      assertValidKey(key);
      const res = await send('delete', objectUrl(config, key), { method: 'DELETE' });
      if (res.status === 404) {
        await res.arrayBuffer();
        return;
      }
      if (!res.ok) {
        throw new Error(
          `storage-s3: delete failed with status ${res.status}${await errorCode(res)}`
        );
      }
      await res.arrayBuffer();
    },
  };
}
