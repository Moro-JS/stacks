// What happens when storage fails or a process dies half way: nothing is left unreachable, and
// the owner's allowance never leaks.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import { files, usage } from '@stack/db/schema/uploads';
import * as svc from '../service.js';
import { sweepUnfinished } from '../sweep.js';
import {
  PNG,
  boot,
  call,
  captureLogger,
  clean,
  handle,
  makeStorageDir,
  removeDir,
  signIn,
  storedKeys,
  testDb,
  upload,
  type Booted,
  type Logged,
} from './support.js';

const PORT = 36958;
const alice = signIn('u-alice');
const logged: Logged[] = [];

let server: Booted;
let dir: string;
// storage-local's own delete, which a test swaps for a failing one and beforeEach puts back.
let realDelete: NonNullable<Booted['storage']['delete']>;

beforeAll(async () => {
  await testDb.select().from(files).limit(1);
  dir = await makeStorageDir();
  server = await boot({
    process: 'api',
    port: PORT,
    storageDir: dir,
    logger: captureLogger(logged),
    config: { modules: { uploads: { maxFilesPerOwner: 1 } } },
  });
  realDelete = server.storage.delete!.bind(server.storage);
});

afterAll(async () => {
  await server.stack.close();
  await handle.close();
  await removeDir(dir);
});

beforeEach(async () => {
  await clean();
  logged.length = 0;
  server.storage.delete = realDelete;
});

const rows = () => testDb.select().from(files);
const used = async () => (await testDb.select().from(usage))[0];

describe('storing fails', () => {
  test('the upload is a generic 500, the reservation is given back and nothing is stored', async () => {
    const original = server.storage.put;
    server.storage.put = async () => {
      throw new Error('disk on fire: secret-detail');
    };
    try {
      const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
      expect(sent.status).toBe(500);
      expect(JSON.stringify(sent.body)).not.toContain('secret-detail');
    } finally {
      server.storage.put = original;
    }
    expect(await rows()).toEqual([]);
    expect(await used()).toMatchObject({ fileCount: 0, totalBytes: 0 });
    expect(await storedKeys(dir)).toEqual([]);
    // The one-file allowance was not spent by the failure.
    expect((await upload(PORT, PNG, { type: 'image/png', user: alice })).status).toBe(200);
  });
});

describe('deleting fails', () => {
  test('the file stays hidden and counted, and the same call can be repeated', async () => {
    const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
    const id = sent.body.data.id;
    const [row] = await rows();

    server.storage.delete = async () => {
      throw new Error('storage unreachable');
    };
    const failed = await call(PORT, 'DELETE', `/files/${id}`, { user: alice });
    expect(failed.status).toBe(500);
    expect(logged.some(l => l.level === 'error' && l.message.includes(row!.storageKey))).toBe(true);

    // Gone from every list and link at once, but the row still says where the bytes are.
    expect((await rows())[0]).toMatchObject({ id, status: 'deleting' });
    expect((await call(PORT, 'GET', '/files', { user: alice })).body.data.items).toEqual([]);
    expect((await call(PORT, 'GET', `/files/${id}`, { user: alice })).status).toBe(404);
    expect((await call(PORT, 'POST', `/files/${id}/link`, { user: alice })).status).toBe(404);
    expect(await used()).toMatchObject({ fileCount: 1 });
    expect(await storedKeys(dir)).toContain(row!.storageKey);

    // Storage is back: repeating the call finishes the job, and the object is gone from disk.
    server.storage.delete = realDelete;
    const again = await call(PORT, 'DELETE', `/files/${id}`, { user: alice });
    expect(again.status).toBe(200);
    expect(await storedKeys(dir)).not.toContain(row!.storageKey);
    expect(await rows()).toEqual([]);
    expect(await used()).toMatchObject({ fileCount: 0, totalBytes: 0 });
  });

  test('a provider with no delete still removes the record, and says so in the log', async () => {
    const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
    const [row] = await rows();
    // A storage provider written for kit 1.0: no `delete` at all.
    delete server.storage.delete;
    const gone = await call(PORT, 'DELETE', `/files/${sent.body.data.id}`, { user: alice });
    expect(gone.status).toBe(200);
    expect(await rows()).toEqual([]);
    expect(logged.some(l => l.level === 'warn' && l.message.includes(row!.storageKey))).toBe(true);
  });
});

describe('the sweep', () => {
  const alicesSubject = { kind: 'user', id: 'u-alice' } as const;
  const later = async () => new Date(Date.now() + 2 * 60 * 60 * 1000);
  const log = captureLogger(logged);

  async function strandedUpload() {
    // A process that died after reserving and before storing or finishing.
    return svc.reserve(
      handle.db,
      alicesSubject,
      {
        id: 'stranded-1',
        storageKey: 'uploads/stranded-1.png',
        ownerId: 'u-alice',
        name: 'x.png',
        contentType: 'image/png',
        size: 10,
        checksum: 'a'.repeat(64),
      },
      { maxFiles: null, maxBytes: null }
    );
  }

  test('removes a pending row an upload never finished, with its object and its count', async () => {
    await strandedUpload();
    expect(await used()).toMatchObject({ fileCount: 1, totalBytes: 10 });
    const deleted: string[] = [];
    const removed = await sweepUnfinished({
      db: handle.db,
      deleteObject: async key => void deleted.push(key),
      emitDeleted: async () => undefined,
      log,
      now: later,
    });
    expect(removed).toBe(1);
    expect(deleted).toEqual(['uploads/stranded-1.png']);
    expect(await rows()).toEqual([]);
    expect(await used()).toMatchObject({ fileCount: 0, totalBytes: 0 });
  });

  test('leaves a recent pending row alone, so an upload in progress is not swept', async () => {
    await strandedUpload();
    const removed = await sweepUnfinished({
      db: handle.db,
      deleteObject: async () => undefined,
      emitDeleted: async () => undefined,
      log,
    });
    expect(removed).toBe(0);
    expect(await rows()).toHaveLength(1);
  });

  test('finishes a delete nobody retried and announces it once', async () => {
    const sent = await upload(PORT, PNG, { type: 'image/png', user: alice });
    server.storage.delete = async () => {
      throw new Error('down');
    };
    await call(PORT, 'DELETE', `/files/${sent.body.data.id}`, { user: alice });
    const [stuck] = await rows();
    expect(stuck!.status).toBe('deleting');
    expect(await storedKeys(dir)).toContain(stuck!.storageKey);

    // Storage is back; the sweep removes the object itself, through the real provider.
    server.storage.delete = realDelete;
    const announced: string[] = [];
    const deps = {
      db: handle.db,
      deleteObject: (key: string) => server.storage.delete!(key),
      emitDeleted: async (_tx: unknown, file: svc.StoredFile) => void announced.push(file.id),
      log,
      now: later,
    };
    expect(await sweepUnfinished(deps)).toBe(1);
    expect(await sweepUnfinished(deps)).toBe(0);
    expect(announced).toEqual([sent.body.data.id]);
    expect(await storedKeys(dir)).not.toContain(stuck!.storageKey);
    expect(await rows()).toEqual([]);
    expect(await used()).toMatchObject({ fileCount: 0, totalBytes: 0 });
  });

  test('keeps the row when the object cannot be removed, and tries again next time', async () => {
    await strandedUpload();
    let fail = true;
    const deps = {
      db: handle.db,
      deleteObject: async () => {
        if (fail) throw new Error('still down');
      },
      emitDeleted: async () => undefined,
      log,
      now: later,
    };
    expect(await sweepUnfinished(deps)).toBe(0);
    expect(await rows()).toHaveLength(1);
    expect(logged.some(l => l.level === 'error' && l.message.includes('stranded-1'))).toBe(true);
    fail = false;
    expect(await sweepUnfinished(deps)).toBe(1);
    expect(await rows()).toEqual([]);
  });

  test('removing a row twice counts it once', async () => {
    const pending = await strandedUpload();
    const first = await svc.removeRow(handle.db, pending);
    const second = await svc.removeRow(handle.db, pending);
    expect([first, second]).toEqual([true, false]);
    expect(await used()).toMatchObject({ fileCount: 0, totalBytes: 0 });
    expect(await testDb.select().from(files).where(eq(files.id, 'stranded-1'))).toEqual([]);
  });
});
