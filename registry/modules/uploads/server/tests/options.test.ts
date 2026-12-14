import { afterAll, describe, expect, test } from 'vitest';
import {
  DEFAULT_ALLOWED_TYPES,
  MAX_LINK_TTL_SECONDS,
  isTypeAllowed,
  optionsSchema,
} from '../options.js';
import { PNG, ZIP, boot, handle, makeStorageDir, removeDir, signIn, upload } from './support.js';

afterAll(() => handle.close());

describe('defaults', () => {
  test('need no configuration', () => {
    const parsed = optionsSchema.parse(undefined);
    expect(parsed).toEqual({
      maxFileBytes: 10 * 1024 * 1024,
      allowedTypes: [...DEFAULT_ALLOWED_TYPES],
      maxFilesPerOwner: null,
      maxTotalBytesPerOwner: null,
      linkTtlSeconds: 300,
      sniffContentType: true,
    });
  });

  test('the default types are images, a PDF, text and office documents, and nothing that runs', () => {
    expect(DEFAULT_ALLOWED_TYPES).toContain('image/png');
    expect(DEFAULT_ALLOWED_TYPES).toContain('application/pdf');
    expect(DEFAULT_ALLOWED_TYPES).toContain(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    );
    for (const risky of [
      'image/svg+xml',
      'text/html',
      'application/javascript',
      'application/zip',
    ]) {
      expect(isTypeAllowed(risky, parsedDefault().allowedTypes)).toBe(false);
    }
  });
});

const parsedDefault = () => optionsSchema.parse({});

describe('allowedTypes', () => {
  test("'*' allows any type", () => {
    const { allowedTypes } = optionsSchema.parse({ allowedTypes: '*' });
    expect(isTypeAllowed('application/zip', allowedTypes)).toBe(true);
    expect(isTypeAllowed('application/octet-stream', allowedTypes)).toBe(true);
  });

  test('an empty list allows nothing', () => {
    const { allowedTypes } = optionsSchema.parse({ allowedTypes: [] });
    expect(allowedTypes).toEqual([]);
    expect(isTypeAllowed('image/png', allowedTypes)).toBe(false);
  });

  test('patterns match the family and are normalized', () => {
    const { allowedTypes } = optionsSchema.parse({
      allowedTypes: [' Image/* ', 'Application/PDF'],
    });
    expect(allowedTypes).toEqual(['image/*', 'application/pdf']);
    expect(isTypeAllowed('image/avif', allowedTypes)).toBe(true);
    expect(isTypeAllowed('application/pdf', allowedTypes)).toBe(true);
    expect(isTypeAllowed('application/pdfx', allowedTypes)).toBe(false);
    expect(isTypeAllowed('video/mp4', allowedTypes)).toBe(false);
  });

  test.each([['*/*'], ['image'], ['image/'], ['/png'], ['image/*/x'], ['text plain/x'], ['']])(
    'rejects the entry %j',
    entry => {
      expect(optionsSchema.safeParse({ allowedTypes: [entry] }).success).toBe(false);
    }
  );
});

describe('numbers', () => {
  test.each([
    [{ maxFileBytes: 0 }],
    [{ maxFileBytes: 1.5 }],
    [{ maxFileBytes: -1 }],
    [{ maxFilesPerOwner: 0 }],
    [{ maxTotalBytesPerOwner: 0 }],
    [{ linkTtlSeconds: 0 }],
    [{ linkTtlSeconds: MAX_LINK_TTL_SECONDS + 1 }],
    [{ sniffContentType: 'yes' }],
  ])('rejects %j', input => {
    expect(optionsSchema.safeParse(input).success).toBe(false);
  });

  test('accepts the edges', () => {
    expect(optionsSchema.safeParse({ linkTtlSeconds: 1 }).success).toBe(true);
    expect(optionsSchema.safeParse({ linkTtlSeconds: MAX_LINK_TTL_SECONDS }).success).toBe(true);
    expect(optionsSchema.safeParse({ maxFilesPerOwner: null }).success).toBe(true);
  });
});

describe('at boot', () => {
  test('a bad option stops the process and names it', async () => {
    const dir = await makeStorageDir();
    try {
      await expect(
        boot({
          process: 'api',
          port: 36953,
          storageDir: dir,
          config: { modules: { uploads: { linkTtlSeconds: 99999999, allowedTypes: ['nope'] } } },
        })
      ).rejects.toThrow(/module "uploads" option "(linkTtlSeconds|allowedTypes\.0)"/);
    } finally {
      await removeDir(dir);
    }
  });

  test('sniffContentType false and allowedTypes "*" let anything through', async () => {
    const dir = await makeStorageDir();
    const server = await boot({
      process: 'api',
      port: 36954,
      storageDir: dir,
      config: { modules: { uploads: { sniffContentType: false, allowedTypes: '*' } } },
    });
    try {
      const user = signIn('u-any');
      // An archive, which the defaults refuse, and a PNG declared as text, which sniffing refuses.
      expect((await upload(36954, ZIP, { type: 'application/zip', user })).status).toBe(200);
      expect((await upload(36954, PNG, { type: 'text/plain', user })).status).toBe(200);
      expect((await upload(36954, PNG, { user })).status).toBe(200);
    } finally {
      await server.stack.close();
      await removeDir(dir);
    }
  });

  test('allowedTypes [] turns uploading off', async () => {
    const dir = await makeStorageDir();
    const server = await boot({
      process: 'api',
      port: 36955,
      storageDir: dir,
      config: { modules: { uploads: { allowedTypes: [] } } },
    });
    try {
      const sent = await upload(36955, PNG, { type: 'image/png', user: signIn('u-none') });
      expect(sent.status).toBe(415);
      expect(sent.body.code).toBe('type_not_allowed');
    } finally {
      await server.stack.close();
      await removeDir(dir);
    }
  });

  test('a larger maxFileBytes works once the server body limit is raised with it', async () => {
    const dir = await makeStorageDir();
    const server = await boot({
      process: 'api',
      port: 36961,
      storageDir: dir,
      config: { modules: { uploads: { maxFileBytes: 15 * 1024 * 1024 } } },
      moro: { server: { bodySizeLimit: '16mb' } },
    });
    try {
      const user = signIn('u-big');
      const twelve = Buffer.alloc(12 * 1024 * 1024, 0x61);
      expect((await upload(36961, twelve, { type: 'text/plain', user })).status).toBe(200);
      const over = Buffer.alloc(15 * 1024 * 1024 + 1, 0x61);
      const refused = await upload(36961, over, { type: 'text/plain', user });
      expect(refused.status).toBe(413);
      expect(refused.body.code).toBe('file_too_large');
    } finally {
      await server.stack.close();
      await removeDir(dir);
    }
  });
});
