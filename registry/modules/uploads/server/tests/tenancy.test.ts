// With tenancy installed a file belongs to the organization the request is for, and what a caller
// may do with it follows their role there. Without tenancy (routes.test.ts, permissions.test.ts)
// it belongs to the user.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { files, usage } from '@stack/db/schema/uploads';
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

const PORT = 36956;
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
    tenant: true,
    roles: { ...roles, viewer: ['file:read'], writer: ['file:write'], nobody: [] },
    config: { modules: { uploads: { maxFilesPerOwner: 2 } } },
  });
});

afterAll(async () => {
  await server.stack.close();
  await handle.close();
  await removeDir(dir);
});

beforeEach(clean);

const asOrg = (org: string, role: string) => ({ org, role });

describe('organization scope', () => {
  test('a file belongs to the organization and every member with read sees it', async () => {
    const sent = await upload(PORT, PNG, {
      name: 'a.png',
      type: 'image/png',
      user: alice,
      ...asOrg('org-1', 'member'),
    });
    expect(sent.status).toBe(200);
    expect(sent.body.data).toMatchObject({ ownerKind: 'org', uploadedBy: 'u-alice' });
    const [row] = await testDb.select().from(files);
    expect(row).toMatchObject({ subjectKind: 'org', subjectId: 'org-1', ownerId: 'u-alice' });

    const seen = await call(PORT, 'GET', '/files', { user: bob, ...asOrg('org-1', 'member') });
    expect(seen.body.data.items.map((f: any) => f.id)).toEqual([sent.body.data.id]);
    const one = await call(PORT, 'GET', `/files/${sent.body.data.id}`, {
      user: bob,
      ...asOrg('org-1', 'member'),
    });
    expect(one.status).toBe(200);
  });

  test('another organization cannot see, link or delete it, even for the same user', async () => {
    const sent = await upload(PORT, PNG, {
      type: 'image/png',
      user: alice,
      ...asOrg('org-1', 'owner'),
    });
    const id = sent.body.data.id;
    const other = { user: alice, ...asOrg('org-2', 'owner') };
    expect((await call(PORT, 'GET', '/files', other)).body.data.items).toEqual([]);
    expect((await call(PORT, 'GET', `/files/${id}`, other)).status).toBe(404);
    expect((await call(PORT, 'POST', `/files/${id}/link`, other)).status).toBe(404);
    expect((await call(PORT, 'DELETE', `/files/${id}`, other)).status).toBe(404);
    expect(
      (await call(PORT, 'GET', `/files/${id}`, { user: alice, ...asOrg('org-1', 'owner') })).status
    ).toBe(200);
  });

  test('a request that is not for an organization is refused', async () => {
    expect((await call(PORT, 'GET', '/files', { user: alice })).status).toBe(403);
    expect((await upload(PORT, PNG, { type: 'image/png', user: alice })).status).toBe(403);
  });

  test('the quota is the organization, not the person', async () => {
    const member = (user: string, org: string) => ({
      user,
      ...asOrg(org, 'member'),
    });
    expect((await upload(PORT, PNG, { type: 'image/png', ...member(alice, 'org-1') })).status).toBe(
      200
    );
    expect((await upload(PORT, PNG, { type: 'image/png', ...member(bob, 'org-1') })).status).toBe(
      200
    );
    const third = await upload(PORT, PNG, { type: 'image/png', ...member(alice, 'org-1') });
    expect(third.status).toBe(409);
    expect(third.body.code).toBe('quota_files');
    // The same person in another organization has a fresh allowance.
    expect((await upload(PORT, PNG, { type: 'image/png', ...member(alice, 'org-2') })).status).toBe(
      200
    );
    const rows = await testDb.select().from(usage);
    expect(rows.map(r => [r.subjectKind, r.subjectId, r.fileCount]).sort()).toEqual([
      ['org', 'org-1', 2],
      ['org', 'org-2', 1],
    ]);
  });
});

describe('permissions by role', () => {
  test('the suggested roles: member reads and writes, admin also deletes', async () => {
    const sent = await upload(PORT, PNG, {
      type: 'image/png',
      user: alice,
      ...asOrg('org-1', 'member'),
    });
    expect(sent.status).toBe(200);
    const id = sent.body.data.id;
    const member = { user: alice, ...asOrg('org-1', 'member') };
    expect((await call(PORT, 'DELETE', `/files/${id}`, member)).status).toBe(403);
    expect((await call(PORT, 'GET', `/files/${id}`, member)).status).toBe(200);
    const admin = { user: bob, ...asOrg('org-1', 'admin') };
    expect((await call(PORT, 'DELETE', `/files/${id}`, admin)).status).toBe(200);
  });

  test('file:read alone cannot upload or delete; file:write alone cannot read', async () => {
    const owner = { user: alice, ...asOrg('org-1', 'owner') };
    const sent = await upload(PORT, PNG, { type: 'image/png', ...owner });
    const id = sent.body.data.id;

    const viewer = { user: bob, ...asOrg('org-1', 'viewer') };
    expect((await call(PORT, 'GET', '/files', viewer)).status).toBe(200);
    expect((await call(PORT, 'GET', `/files/${id}`, viewer)).status).toBe(200);
    expect((await call(PORT, 'POST', `/files/${id}/link`, viewer)).status).toBe(200);
    expect((await call(PORT, 'GET', '/limits', viewer)).status).toBe(200);
    expect((await upload(PORT, PNG, { type: 'image/png', ...viewer })).status).toBe(403);
    expect((await call(PORT, 'DELETE', `/files/${id}`, viewer)).status).toBe(403);

    const writer = { user: bob, ...asOrg('org-1', 'writer') };
    expect((await upload(PORT, PNG, { type: 'image/png', ...writer })).status).toBe(200);
    expect((await call(PORT, 'GET', '/files', writer)).status).toBe(403);
    expect((await call(PORT, 'POST', `/files/${id}/link`, writer)).status).toBe(403);
    expect((await call(PORT, 'DELETE', `/files/${id}`, writer)).status).toBe(403);

    const nobody = { user: bob, ...asOrg('org-1', 'nobody') };
    expect((await call(PORT, 'GET', '/files', nobody)).status).toBe(403);
    expect((await upload(PORT, PNG, { type: 'image/png', ...nobody })).status).toBe(403);
    expect((await call(PORT, 'DELETE', `/files/${id}`, nobody)).status).toBe(403);

    // Refused calls changed nothing.
    expect(await testDb.select().from(files)).toHaveLength(2);
  });
});
