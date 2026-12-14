import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { sanitizeDownloadName, type StorageCapability } from '@morojs/stacks/kit';
import { assertValidKey, pathFor } from './keys.js';

export const DOWNLOAD_PATH = '/api/storage-local/download';
export const MAX_EXPIRES_SECONDS = 7 * 24 * 60 * 60;
const DEFAULT_TYPE = 'application/octet-stream';

export interface StoredObject {
  body: Uint8Array;
  contentType: string;
}

export interface LocalStorage {
  capability: StorageCapability;
  /** The object a signed download asks for, or null when the signature, expiry or key is bad. */
  readSigned(
    key: unknown,
    expires: unknown,
    sig: unknown,
    name?: unknown
  ): Promise<StoredObject | null>;
}

// The download name is part of what is signed, so a link cannot be given another name. A link
// without one signs exactly what it did in 1.0, so links issued before an update still verify.
function sign(secret: string, key: string, expires: number, name?: string): Buffer {
  const payload = name === undefined ? `${expires}\n${key}` : `${expires}\n${key}\n${name}`;
  return createHmac('sha256', secret).update(payload).digest();
}

function validContentType(value: string): boolean {
  // eslint-disable-next-line no-control-regex
  return value.length > 0 && value.length <= 255 && !/[\x00-\x1f\x7f]/.test(value);
}

export function createLocalStorage(options: {
  dir: string;
  secret: string;
  appUrl: string;
  now?: () => number;
}): LocalStorage {
  const root = resolve(options.dir);
  const objects = join(root, 'objects');
  const meta = join(root, 'meta');
  const tmp = join(root, 'tmp');
  const now = options.now ?? Date.now;

  async function contained(path: string): Promise<boolean> {
    // A symlink inside the folder must not lead out of it.
    const real = await realpath(path);
    const realObjects = await realpath(objects);
    return real.startsWith(realObjects + sep);
  }

  async function read(key: string): Promise<StoredObject | null> {
    const path = pathFor(objects, key);
    let body: Buffer;
    try {
      if (!(await contained(path))) return null;
      body = await readFile(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EISDIR') return null;
      throw error;
    }
    let contentType = DEFAULT_TYPE;
    try {
      const stored = JSON.parse(await readFile(pathFor(meta, key), 'utf8')) as {
        contentType?: unknown;
      };
      if (typeof stored.contentType === 'string' && validContentType(stored.contentType)) {
        contentType = stored.contentType;
      }
    } catch {
      // No usable metadata: the bytes are served as an opaque download.
    }
    return { body, contentType };
  }

  async function writeAtomic(target: string, data: Uint8Array | string): Promise<void> {
    await mkdir(dirname(target), { recursive: true });
    await mkdir(tmp, { recursive: true });
    const temp = join(tmp, randomBytes(12).toString('hex'));
    try {
      await writeFile(temp, data);
      await rename(temp, target);
    } catch (error) {
      await rm(temp, { force: true });
      throw error;
    }
  }

  const capability: StorageCapability = {
    async put(key, body, opts) {
      assertValidKey(key);
      const contentType = opts?.contentType ?? DEFAULT_TYPE;
      if (!validContentType(contentType)) throw new Error('storage-local: invalid content type');
      await writeAtomic(pathFor(meta, key), JSON.stringify({ contentType }));
      await writeAtomic(pathFor(objects, key), body);
    },

    async get(key) {
      const found = await read(key);
      return found ? found.body : null;
    },

    async signedUrl(key, expiresInSeconds, signOptions) {
      assertValidKey(key);
      if (
        !Number.isInteger(expiresInSeconds) ||
        expiresInSeconds < 1 ||
        expiresInSeconds > MAX_EXPIRES_SECONDS
      ) {
        throw new Error(
          `storage-local: expiresInSeconds must be a whole number from 1 to ${MAX_EXPIRES_SECONDS}`
        );
      }
      const expires = Math.floor(now() / 1000) + expiresInSeconds;
      const name =
        signOptions?.downloadName === undefined
          ? undefined
          : sanitizeDownloadName(signOptions.downloadName);
      const sig = sign(options.secret, key, expires, name).toString('base64url');
      const query = new URLSearchParams({ key, expires: String(expires), sig });
      if (name !== undefined) query.set('name', name);
      return `${options.appUrl.replace(/\/+$/, '')}${DOWNLOAD_PATH}?${query}`;
    },

    // Idempotent: a key that is not there is already deleted. The metadata goes first, so a
    // crash between the two leaves bytes without a type (served as a download) rather than a
    // type for nothing.
    async delete(key) {
      assertValidKey(key);
      await rm(pathFor(meta, key), { force: true });
      await rm(pathFor(objects, key), { force: true });
    },
  };

  return {
    capability,
    async readSigned(key, expires, sig, name) {
      if (typeof key !== 'string' || typeof expires !== 'string' || typeof sig !== 'string') {
        return null;
      }
      if (!/^\d{1,12}$/.test(expires)) return null;
      try {
        assertValidKey(key);
      } catch {
        return null;
      }
      const given = Buffer.from(sig, 'base64url');
      if (name !== undefined && typeof name !== 'string') return null;
      const wanted = sign(options.secret, key, Number(expires), name);
      if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
      if (Number(expires) * 1000 <= now()) return null;
      return read(key);
    },
  };
}

/** Types a browser can show without running anything; everything else downloads. */
export function isInlineType(contentType: string): boolean {
  const base = contentType.split(';')[0]!.trim().toLowerCase();
  return (
    base === 'application/pdf' ||
    /^image\/(png|jpeg|gif|webp|avif|bmp)$/.test(base) ||
    /^audio\/[a-z0-9.+-]+$/.test(base) ||
    /^video\/[a-z0-9.+-]+$/.test(base)
  );
}
