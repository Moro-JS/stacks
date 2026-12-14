// Without tenancy a signed-in caller holds the role `self` in place of an organization role, so
// the role map decides what a person may do with their own files.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { files } from '@stack/db/schema/uploads';
import {
  PNG,
  boot,
  call,
  clean,
  handle,
  makeStorageDir,
  removeDir,
  roles,
  signIn,
  testDb,
  upload,
  type Booted,
} from './support.js';

const PORT = 36957;
const alice = signIn('u-alice');

let dir: string;

beforeAll(async () => {
  await testDb.select().from(files).limit(1);
  dir = await makeStorageDir();
});

afterAll(async () => {
  await handle.close();
  await removeDir(dir);
});

beforeEach(clean);

async function withRoles<T>(map: Record<string, string[]>, run: () => Promise<T>): Promise<T> {
  const server: Booted = await boot({ process: 'api', port: PORT, storageDir: dir, roles: map });
  try {
    return await run();
  } finally {
    await server.stack.close();
  }
}

describe('the suggested roles', () => {
  test('let a signed-in person do everything with their own files', async () => {
    await withRoles(roles, async () => {
      const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
      expect(sent.status).toBe(200);
      expect((await call(PORT, 'GET', '/files', { user: alice })).status).toBe(200);
      expect(
        (await call(PORT, 'POST', `/files/${sent.body.data.id}/link`, { user: alice })).status
      ).toBe(200);
      expect(
        (await call(PORT, 'DELETE', `/files/${sent.body.data.id}`, { user: alice })).status
      ).toBe(200);
    });
  });
});

describe('each permission', () => {
  test('file:write is what uploading needs', async () => {
    await withRoles({ self: ['file:read', 'file:delete'] }, async () => {
      const refused = await upload(PORT, PNG, { type: 'image/png', user: alice });
      expect(refused.status).toBe(403);
      expect(await testDb.select().from(files)).toEqual([]);
    });
  });

  test('file:read is what listing, details, links and limits need', async () => {
    const id = await withRoles(roles, async () => {
      const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
      return sent.body.data.id as string;
    });
    await withRoles({ self: ['file:write', 'file:delete'] }, async () => {
      for (const [method, path] of [
        ['GET', '/files'],
        ['GET', `/files/${id}`],
        ['POST', `/files/${id}/link`],
        ['GET', '/limits'],
      ] as const) {
        expect((await call(PORT, method, path, { user: alice })).status, `${method} ${path}`).toBe(
          403
        );
      }
    });
  });

  test('file:delete is what deleting needs, and a refusal removes nothing', async () => {
    const id = await withRoles(roles, async () => {
      const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
      return sent.body.data.id as string;
    });
    await withRoles({ self: ['file:read', 'file:write'] }, async () => {
      expect((await call(PORT, 'DELETE', `/files/${id}`, { user: alice })).status).toBe(403);
      expect((await call(PORT, 'GET', `/files/${id}`, { user: alice })).status).toBe(200);
    });
  });

  test('a person with no grant at all is refused everywhere', async () => {
    await withRoles({}, async () => {
      expect((await call(PORT, 'GET', '/files', { user: alice })).status).toBe(403);
      expect((await upload(PORT, PNG, { type: 'image/png', user: alice })).status).toBe(403);
      expect((await call(PORT, 'DELETE', '/files/x', { user: alice })).status).toBe(403);
    });
  });
});
