import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import type { Stack } from '@morojs/stacks/kit';
import { jobs } from '@stack/db/schema/queue-db';
import {
  boot,
  call as rawCall,
  clean,
  handle,
  nobody,
  operator,
  probe,
  seed,
  sleep,
  testDb,
  viewer,
  waitFor,
  type Caller,
} from './support.js';

const API_PORT = 37150;
const WORKER_PORT = 37151;

const call = (method: string, path: string, as?: Caller) => rawCall(API_PORT, method, path, { as });

let api: Stack;
let worker: Stack;

beforeAll(async () => {
  await testDb.select().from(jobs).limit(1);
  api = await boot({ process: 'api', port: API_PORT });
  worker = await boot({ process: 'worker', port: WORKER_PORT });
});

afterAll(async () => {
  await worker.close();
  await api.close();
  await handle.close();
});

beforeEach(clean);

const failure = (reply: { status: number; body: any }, status: number, code: string) => {
  expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ success: false, code });
  expect(typeof reply.body.error).toBe('string');
};

const row = async (id: string) => (await testDb.select().from(jobs).where(eq(jobs.id, id)))[0];

/** Rows created `n` milliseconds apart, oldest first. */
async function seedSeries(count: number, extra: Parameters<typeof seed>[0] = {}) {
  const start = Date.now() - count * 1000;
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    ids.push(await seed({ createdAt: new Date(start + i * 1000), ...extra }));
  }
  return ids;
}

describe('access', () => {
  const routes: [string, string, string][] = [
    ['GET', '/stats', 'jobs:read'],
    ['GET', '/jobs', 'jobs:read'],
    ['GET', '/jobs/x', 'jobs:read'],
    ['POST', '/jobs/x/retry', 'jobs:manage'],
    ['DELETE', '/jobs/x', 'jobs:manage'],
  ];

  test.each(routes)('%s %s without a session is 401', async (method, path) => {
    failure(await call(method, path), 401, 'unauthenticated');
  });

  test.each(routes)('%s %s for a role with no job permission is 403', async (method, path) => {
    failure(await call(method, path, nobody), 403, 'forbidden');
  });

  test.each(routes.filter(r => r[2] === 'jobs:manage'))(
    '%s %s for a viewer is 403 and changes nothing',
    async (method, path) => {
      const id = await seed({ status: 'failed', finishedAt: new Date() });
      const url = path.replace('/x', `/${id}`);
      failure(await call(method, url, viewer), 403, 'forbidden');
      expect((await row(id))?.status).toBe('failed');
    }
  );

  test.each(routes.filter(r => r[2] === 'jobs:read'))(
    '%s %s is allowed for a viewer',
    async (method, path) => {
      const id = await seed();
      const reply = await call(method, path.replace('/x', `/${id}`), viewer);
      expect(reply.status).toBe(200);
    }
  );

  test('the permission is checked before the job is looked up', async () => {
    // A 404 for a missing job must not tell a caller without the permission which ids exist.
    failure(await call('GET', '/jobs/missing', nobody), 403, 'forbidden');
    failure(await call('DELETE', '/jobs/missing', viewer), 403, 'forbidden');
  });
});

describe('stats', () => {
  test('counts by status, always all four', async () => {
    const empty = await call('GET', '/stats', operator);
    expect(empty.body.data).toEqual({
      counts: { pending: 0, active: 0, done: 0, failed: 0 },
      oldestPendingAgeMs: null,
      failedByName: [],
    });
    await seed({ status: 'pending' });
    await seed({ status: 'pending' });
    await seed({ status: 'done', finishedAt: new Date() });
    await seed({ status: 'active', lockedBy: 'w1', lockedUntil: new Date(Date.now() + 60_000) });
    await seed({ status: 'failed', finishedAt: new Date() });
    const reply = await call('GET', '/stats', operator);
    expect(reply.status).toBe(200);
    expect(reply.body.data.counts).toEqual({ pending: 2, active: 1, done: 1, failed: 1 });
  });

  test('the oldest pending age counts only jobs that are already due', async () => {
    await seed({ status: 'pending', runAt: new Date(Date.now() + 3_600_000) });
    expect((await call('GET', '/stats', operator)).body.data.oldestPendingAgeMs).toBeNull();

    await seed({ status: 'pending', runAt: new Date(Date.now() - 90_000) });
    await seed({ status: 'pending', runAt: new Date(Date.now() - 10_000) });
    const age = (await call('GET', '/stats', operator)).body.data.oldestPendingAgeMs;
    expect(age).toBeGreaterThan(80_000);
    expect(age).toBeLessThan(180_000);
  });

  test('failed jobs are counted by name, most first', async () => {
    const failed = { status: 'failed', finishedAt: new Date() } as const;
    await seed({ ...failed, name: 'mail.send' });
    await seed({ ...failed, name: 'billing.sync' });
    await seed({ ...failed, name: 'billing.sync' });
    await seed({ ...failed, name: 'billing.sync' });
    await seed({ status: 'done', name: 'mail.send', finishedAt: new Date() });
    const reply = await call('GET', '/stats', operator);
    expect(reply.body.data.failedByName).toEqual([
      { name: 'billing.sync', count: 3 },
      { name: 'mail.send', count: 1 },
    ]);
  });
});

describe('listJobs', () => {
  test('returns the documented fields, newest first', async () => {
    const ids = await seedSeries(3, { name: 'test.fields' });
    const reply = await call('GET', '/jobs', viewer);
    expect(reply.status).toBe(200);
    expect(reply.body.data.nextCursor).toBeNull();
    expect(reply.body.data.jobs.map((j: any) => j.id)).toEqual([...ids].reverse());
    expect(Object.keys(reply.body.data.jobs[0]).sort()).toEqual(
      [
        'attempts',
        'createdAt',
        'finishedAt',
        'id',
        'lastError',
        'lockedBy',
        'maxAttempts',
        'name',
        'payloadPreview',
        'runAt',
        'status',
      ].sort()
    );
  });

  test('the payload preview and the error are cut short; the detail has everything', async () => {
    const payload = { secret: 'x'.repeat(5000), email: 'someone@example.test' };
    const id = await seed({
      status: 'failed',
      payload,
      lastError: `Error: ${'e'.repeat(3000)}`,
      finishedAt: new Date(),
    });
    const listed = (await call('GET', '/jobs', viewer)).body.data.jobs[0];
    expect(listed.payloadPreview.length).toBeLessThanOrEqual(200);
    // jsonb reorders keys, so only the shape is stable.
    expect(listed.payloadPreview.startsWith('{"')).toBe(true);
    expect(listed.payloadPreview.endsWith('…')).toBe(true);
    expect(listed.lastError.length).toBeLessThanOrEqual(200);
    const detail = (await call('GET', `/jobs/${id}`, viewer)).body.data;
    expect(detail.payload).toEqual(payload);
    expect(detail.lastError).toHaveLength(3007);
  });

  test('a short payload is shown whole', async () => {
    await seed({ payload: { a: [1, 2], b: null } });
    const listed = (await call('GET', '/jobs', viewer)).body.data.jobs[0];
    expect(listed.payloadPreview).toBe('{"a":[1,2],"b":null}');
  });

  test('filters by status', async () => {
    await seed({ status: 'done', finishedAt: new Date() });
    const failed = await seed({ status: 'failed', finishedAt: new Date() });
    await seed({ status: 'pending' });
    const reply = await call('GET', '/jobs?status=failed', viewer);
    expect(reply.body.data.jobs.map((j: any) => j.id)).toEqual([failed]);
    failure(await call('GET', '/jobs?status=exploded', viewer), 400, 'validation_failed');
  });

  test('filters by name prefix, treating % and _ literally', async () => {
    const a = await seed({ name: 'billing.sync' });
    const b = await seed({ name: 'billing.close' });
    await seed({ name: 'mail.billing' });
    await seed({ name: 'a_b.x' });
    await seed({ name: 'axb.x' });
    await seed({ name: '100%.x' });
    await seed({ name: '1000.x' });

    const ids = async (query: string) =>
      (await call('GET', `/jobs?${query}`, viewer)).body.data.jobs.map((j: any) => j.name).sort();
    expect(await ids('name=billing.')).toEqual(['billing.close', 'billing.sync']);
    expect(await ids('name=billing.sync')).toEqual(['billing.sync']);
    expect(await ids('name=a_')).toEqual(['a_b.x']);
    expect(await ids(`name=${encodeURIComponent('100%')}`)).toEqual(['100%.x']);
    expect(await ids('name=nothing')).toEqual([]);
    // Names are lower-case, so the prefix is too: the same answer on every database.
    expect(await ids('name=Billing.')).toEqual(['billing.close', 'billing.sync']);
    expect(await ids('name=BILLING.SYNC')).toEqual(['billing.sync']);
    void a;
    void b;
  });

  test('status and name combine', async () => {
    await seed({ name: 'billing.sync', status: 'done', finishedAt: new Date() });
    const hit = await seed({ name: 'billing.sync', status: 'failed', finishedAt: new Date() });
    await seed({ name: 'mail.send', status: 'failed', finishedAt: new Date() });
    const reply = await call('GET', '/jobs?status=failed&name=billing.', viewer);
    expect(reply.body.data.jobs.map((j: any) => j.id)).toEqual([hit]);
  });

  test('limit defaults to 50 and is at most 200', async () => {
    const rows = Array.from({ length: 210 }, (_, i) => ({
      id: `bulk-${String(i).padStart(4, '0')}`,
      name: 'test.bulk',
      payload: {},
      runAt: new Date(),
      createdAt: new Date(Date.now() - i * 1000),
    }));
    for (let i = 0; i < rows.length; i += 70) {
      await testDb.insert(jobs).values(rows.slice(i, i + 70));
    }
    const dflt = (await call('GET', '/jobs', viewer)).body.data;
    expect(dflt.jobs).toHaveLength(50);
    expect(dflt.nextCursor).toEqual(expect.any(String));
    const max = (await call('GET', '/jobs?limit=200', viewer)).body.data;
    expect(max.jobs).toHaveLength(200);
    failure(await call('GET', '/jobs?limit=201', viewer), 400, 'validation_failed');
    failure(await call('GET', '/jobs?limit=0', viewer), 400, 'validation_failed');
    failure(await call('GET', '/jobs?limit=abc', viewer), 400, 'validation_failed');
  });

  test('pages across three pages in a stable order while new jobs arrive', async () => {
    const original = await seedSeries(7, { name: 'test.page' });
    const expected = [...original].reverse();

    const first = (await call('GET', '/jobs?limit=3', viewer)).body.data;
    expect(first.jobs.map((j: any) => j.id)).toEqual(expected.slice(0, 3));
    expect(first.nextCursor).toEqual(expect.any(String));

    // Newer jobs arrive between the requests; the next page must neither repeat nor skip.
    const arrived = [await seed({ name: 'test.page' }), await seed({ name: 'test.page' })];

    const second = (
      await call('GET', `/jobs?limit=3&cursor=${encodeURIComponent(first.nextCursor)}`, viewer)
    ).body.data;
    expect(second.jobs.map((j: any) => j.id)).toEqual(expected.slice(3, 6));
    expect(second.nextCursor).toEqual(expect.any(String));

    await seed({ name: 'test.page' });
    const third = (
      await call('GET', `/jobs?limit=3&cursor=${encodeURIComponent(second.nextCursor)}`, viewer)
    ).body.data;
    expect(third.jobs.map((j: any) => j.id)).toEqual(expected.slice(6));
    expect(third.nextCursor).toBeNull();

    // A fresh listing starts at the newest, which are the ones that arrived.
    const fresh = (await call('GET', '/jobs?limit=3', viewer)).body.data;
    expect(fresh.jobs.map((j: any) => j.id)).not.toContain(expected[0]);
    expect(arrived.length).toBe(2);
  });

  test('jobs created in the same millisecond are neither repeated nor skipped', async () => {
    const at = new Date(Date.now() - 5000);
    const ids = [];
    for (let i = 0; i < 6; i++) ids.push(await seed({ createdAt: at }));
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let guard = 0; guard < 10; guard++) {
      const query: string = `/jobs?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      const page = (await call('GET', query, viewer)).body.data;
      seen.push(...page.jobs.map((j: any) => j.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toEqual([...ids].sort().reverse());
  });

  test('keeps its filters across pages', async () => {
    await seedSeries(4, { name: 'billing.sync' });
    await seedSeries(4, { name: 'mail.send' });
    const first = (await call('GET', '/jobs?limit=3&name=billing.', viewer)).body.data;
    const second = (
      await call(
        'GET',
        `/jobs?limit=3&name=billing.&cursor=${encodeURIComponent(first.nextCursor)}`,
        viewer
      )
    ).body.data;
    expect([...first.jobs, ...second.jobs].map((j: any) => j.name)).toEqual(
      Array(4).fill('billing.sync')
    );
    expect(second.nextCursor).toBeNull();
  });

  test('a cursor that is not one is a 400', async () => {
    failure(await call('GET', '/jobs?cursor=not-a-cursor', viewer), 400, 'invalid_cursor');
    const odd = Buffer.from(JSON.stringify(['x', 1])).toString('base64url');
    failure(await call('GET', `/jobs?cursor=${odd}`, viewer), 400, 'invalid_cursor');
  });
});

describe('getJob', () => {
  test('returns the whole job', async () => {
    const id = await seed({
      name: 'billing.sync',
      payload: { invoice: 'inv_1', lines: [{ sku: 'a', qty: 2 }] },
      status: 'failed',
      attempts: 5,
      maxAttempts: 5,
      lastError: 'Error: nope\n    at somewhere',
      dedupeKey: 'billing.sync:1',
      finishedAt: new Date(),
    });
    const reply = await call('GET', `/jobs/${id}`, viewer);
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject({
      id,
      name: 'billing.sync',
      status: 'failed',
      attempts: 5,
      maxAttempts: 5,
      payload: { invoice: 'inv_1', lines: [{ sku: 'a', qty: 2 }] },
      lastError: 'Error: nope\n    at somewhere',
      dedupeKey: 'billing.sync:1',
      lockedUntil: null,
      lockedBy: null,
    });
  });

  test('an unknown id is 404', async () => {
    failure(await call('GET', '/jobs/does-not-exist', viewer), 404, 'not_found');
  });
});

describe('retryJob', () => {
  test('puts a failed job back to pending with its attempts reset', async () => {
    const id = await seed({
      status: 'failed',
      attempts: 5,
      maxAttempts: 5,
      lastError: 'boom',
      finishedAt: new Date(),
      runAt: new Date(Date.now() - 60_000),
    });
    const reply = await call('POST', `/jobs/${id}/retry`, operator);
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject({ id, status: 'pending', attempts: 0, finishedAt: null });
    const stored = await row(id);
    expect(stored).toMatchObject({
      status: 'pending',
      attempts: 0,
      lockedBy: null,
      finishedAt: null,
    });
    // It is due now, not at the time of its last run.
    expect(stored!.runAt.getTime()).toBeGreaterThan(Date.now() - 5000);
  });

  test('a job that is not failed is a 409 with its own code, and is left alone', async () => {
    for (const status of ['pending', 'active', 'done'] as const) {
      const id = await seed({
        status,
        attempts: 2,
        lockedBy: status === 'active' ? 'w1' : null,
        lockedUntil: status === 'active' ? new Date(Date.now() + 60_000) : null,
      });
      failure(await call('POST', `/jobs/${id}/retry`, operator), 409, 'job_not_failed');
      expect(await row(id)).toMatchObject({ status, attempts: 2 });
    }
  });

  test('an unknown id is 404', async () => {
    failure(await call('POST', '/jobs/does-not-exist/retry', operator), 404, 'not_found');
  });

  test('of many concurrent retries of one job exactly one wins', async () => {
    const id = await seed({ status: 'failed', attempts: 5, finishedAt: new Date() });
    const replies = await Promise.all(
      Array.from({ length: 8 }, () => call('POST', `/jobs/${id}/retry`, operator))
    );
    expect(replies.filter(r => r.status === 200)).toHaveLength(1);
    for (const r of replies.filter(r => r.status !== 200)) failure(r, 409, 'job_not_failed');
  });

  test('a worker runs the job again', async () => {
    // The probe fails until told otherwise; one attempt is all this job gets.
    const id = await seed({ name: 'probe.work', maxAttempts: 1 });
    await waitFor(async () => (await row(id))?.status === 'failed');
    expect(probe.ran).toEqual([]);
    expect((await row(id))?.lastError).toContain('probe says no');

    probe.fail = false;
    const reply = await call('POST', `/jobs/${id}/retry`, operator);
    expect(reply.status).toBe(200);
    await waitFor(async () => (await row(id))?.status === 'done');
    expect(probe.ran).toEqual([id]);
    expect((await row(id))?.attempts).toBe(1);
  });
});

describe('deleteJob', () => {
  test.each(['failed', 'done', 'pending'] as const)('deletes a %s job', async status => {
    const id = await seed({ status, finishedAt: status === 'pending' ? null : new Date() });
    const other = await seed();
    const reply = await call('DELETE', `/jobs/${id}`, operator);
    expect(reply.status).toBe(200);
    expect(reply.body).toEqual({ success: true, data: null });
    expect(await row(id)).toBeUndefined();
    expect(await row(other)).toBeDefined();
  });

  test('never an active job', async () => {
    const id = await seed({
      status: 'active',
      lockedBy: 'w1',
      lockedUntil: new Date(Date.now() + 60_000),
      attempts: 1,
    });
    failure(await call('DELETE', `/jobs/${id}`, operator), 409, 'job_active');
    expect(await row(id)).toMatchObject({ status: 'active', lockedBy: 'w1' });
  });

  test('an unknown id is 404, and a second delete too', async () => {
    failure(await call('DELETE', '/jobs/does-not-exist', operator), 404, 'not_found');
    const id = await seed({ status: 'done', finishedAt: new Date() });
    expect((await call('DELETE', `/jobs/${id}`, operator)).status).toBe(200);
    failure(await call('DELETE', `/jobs/${id}`, operator), 404, 'not_found');
  });

  test('a pending job a worker takes at the same moment is either deleted or left running', async () => {
    // Whoever the database serializes first wins; the loser must not leave a half state.
    for (let i = 0; i < 6; i++) {
      probe.fail = false;
      const id = await seed({ name: 'probe.work', maxAttempts: 1 });
      const reply = await call('DELETE', `/jobs/${id}`, operator);
      await sleep(60);
      const stored = await row(id);
      if (reply.status === 200) expect(stored).toBeUndefined();
      else {
        failure(reply, 409, 'job_active');
        expect(stored).toBeDefined();
      }
    }
  });
});
