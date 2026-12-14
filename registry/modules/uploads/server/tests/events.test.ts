import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { files } from '@stack/db/schema/uploads';
import { jobs } from '@stack/db/schema/queue-db';
import * as svc from '../service.js';
import {
  PNG,
  boot,
  call,
  clean,
  drain,
  handle,
  makeStorageDir,
  received,
  removeDir,
  signIn,
  testDb,
  upload,
  waitFor,
  type Booted,
} from './support.js';

const API = 36959;
const WORKER = 36960;
const alice = signIn('u-alice');

let api: Booted;
let worker: Booted;
let dir: string;

beforeAll(async () => {
  await testDb.select().from(files).limit(1);
  dir = await makeStorageDir();
  api = await boot({ process: 'api', port: API, storageDir: dir });
  worker = await boot({ process: 'worker', port: WORKER, storageDir: dir });
});

afterAll(async () => {
  await worker.stack.close();
  await api.stack.close();
  await handle.close();
  await removeDir(dir);
});

beforeEach(clean);

describe('events', () => {
  test('uploads.file.created and uploads.file.deleted reach subscribers in the worker', async () => {
    const sent = await upload(API, PNG, { name: 'logo.png', type: 'image/png', user: alice });
    const id = sent.body.data.id;
    await waitFor(() => received.length >= 1);
    expect(received[0]).toEqual({
      name: 'uploads.file.created',
      payload: {
        fileId: id,
        ownerKind: 'user',
        ownerId: 'u-alice',
        uploadedBy: 'u-alice',
        name: 'logo.png',
        contentType: 'image/png',
        size: PNG.length,
      },
    });

    await call(API, 'DELETE', `/files/${id}`, { user: alice });
    await waitFor(() => received.length >= 2);
    expect(received[1]).toEqual({
      name: 'uploads.file.deleted',
      payload: {
        fileId: id,
        ownerKind: 'user',
        ownerId: 'u-alice',
        uploadedBy: 'u-alice',
        name: 'logo.png',
        size: PNG.length,
      },
    });
    await drain();
  });

  test('an upload that is refused emits nothing', async () => {
    await upload(API, PNG, { type: 'application/zip', user: alice });
    await upload(API, PNG, { type: 'text/plain', user: alice });
    await drain();
    expect(received).toEqual([]);
    expect(await testDb.select().from(jobs)).toEqual([]);
  });

  test('the event is queued in the same transaction as the write', async () => {
    // A write whose event cannot be queued rolls back with it: the file does not become visible.
    const pending = await svc.reserve(
      handle.db,
      { kind: 'user', id: 'u-alice' },
      {
        id: 'tx-1',
        storageKey: 'uploads/tx-1.png',
        ownerId: 'u-alice',
        name: 'x.png',
        contentType: 'image/png',
        size: 1,
        checksum: 'b'.repeat(64),
      },
      { maxFiles: null, maxBytes: null }
    );
    await expect(
      svc.finalize(handle.db, pending.id, async () => {
        throw new Error('queue refused');
      })
    ).rejects.toThrow('queue refused');
    const [row] = await testDb.select().from(files);
    expect(row!.status).toBe('pending');
    expect(await testDb.select().from(jobs)).toEqual([]);
  });
});
