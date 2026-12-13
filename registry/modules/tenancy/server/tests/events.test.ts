import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import type { Stack } from '@morojs/stacks/kit';
import { jobs } from '@stack/db/schema/queue-db';
import { invites, members, orgs } from '@stack/db/schema/tenancy';
import * as svc from '../service.js';
import {
  APP_URL,
  boot,
  call as rawCall,
  captureLogger,
  clean,
  drain,
  emitAsAuth,
  handle,
  received,
  sentMail,
  signIn,
  testDb,
  waitFor,
  type Logged,
} from './support.js';

const API = 36560;
const WORKER = 36561;
const call = (method: string, path: string, options?: Parameters<typeof rawCall>[3]) =>
  rawCall(API, method, path, options);

const alice = signIn('u-alice', 'Alice');
const bob = signIn('u-bob', 'Bob');
const eve = signIn('u-eve', 'Eve', 'eve@example.test');

let api: Stack;
let worker: Stack | undefined;

beforeAll(async () => {
  await testDb.select().from(orgs).limit(1);
  api = await boot({ process: 'api', port: API });
});

afterAll(async () => {
  await api.close();
  await handle.close();
});

beforeEach(clean);

afterEach(async () => {
  // Let the worker finish what the test queued before the next test clears the tables.
  if (worker) await drain();
});

const stop = async () => {
  await worker?.close();
  worker = undefined;
};

const eventsNamed = (name: string) => received.filter(e => e.name === name);

describe('with a worker and a mailer', () => {
  beforeAll(async () => {
    worker = await boot({ process: 'worker', port: WORKER, mailer: true });
  });
  afterAll(stop);

  test('auth.user.created creates the personal organisation, and a first request adds no second', async () => {
    await emitAsAuth('auth.user.created', {
      userId: 'u-eve',
      email: 'eve@example.test',
      name: 'Eve',
    });
    const org = await waitFor(
      async () => (await svc.findPersonalOrg(testDb, 'u-eve')) ?? undefined
    );
    expect(org.name).toBe('Eve');
    expect((await svc.getMembership(testDb, org.id, 'u-eve'))?.role).toBe('owner');

    const reply = await call('GET', '/current', { user: eve });
    expect(reply.body.data.org.id).toBe(org.id);
    expect(await testDb.select().from(orgs)).toHaveLength(1);

    await waitFor(() => eventsNamed('tenancy.org.created').length > 0);
    expect(eventsNamed('tenancy.org.created')).toEqual([
      { name: 'tenancy.org.created', payload: { orgId: org.id, createdBy: 'u-eve' } },
    ]);
  });

  test('the event falls back to the email when the user has no name', async () => {
    await emitAsAuth('auth.user.created', {
      userId: 'u-eve',
      email: 'eve@example.test',
      name: null,
    });
    const org = await waitFor(
      async () => (await svc.findPersonalOrg(testDb, 'u-eve')) ?? undefined
    );
    expect(org.name).toBe('eve');
  });

  test('a user created by first request is not created again by a late event', async () => {
    await call('GET', '/current', { user: eve });
    await emitAsAuth('auth.user.created', {
      userId: 'u-eve',
      email: 'eve@example.test',
      name: 'Eve',
    });
    await drain();
    expect(await testDb.select().from(orgs)).toHaveLength(1);
    expect(eventsNamed('tenancy.org.created')).toHaveLength(1);
  });

  test('creating an organisation delivers tenancy.org.created', async () => {
    const reply = await call('POST', '/orgs', { user: alice, body: { name: 'Acme' } });
    const id = reply.body.data.id;
    await waitFor(() => eventsNamed('tenancy.org.created').some(e => e.payload.orgId === id));
    expect(eventsNamed('tenancy.org.created').find(e => e.payload.orgId === id)?.payload).toEqual({
      orgId: id,
      createdBy: 'u-alice',
    });
  });

  test('accepting an invite delivers tenancy.member.added; removing delivers tenancy.member.removed', async () => {
    const org = await svc.createOrg(testDb, { name: 'Acme', createdBy: 'u-alice' });
    const made = await call('POST', `/orgs/${org.id}/invites`, {
      user: alice,
      body: { email: 'bob@example.test', role: 'admin' },
    });
    const [row] = await testDb.select().from(invites).where(eq(invites.id, made.body.data.id));
    await call('POST', '/invites/accept', { user: bob, body: { token: row.token } });
    await waitFor(() => eventsNamed('tenancy.member.added').length > 0);
    expect(eventsNamed('tenancy.member.added')).toEqual([
      {
        name: 'tenancy.member.added',
        payload: { orgId: org.id, userId: 'u-bob', role: 'admin' },
      },
    ]);

    const removed = await call('DELETE', `/orgs/${org.id}/members/u-bob`, { user: bob });
    expect(removed.status).toBe(200);
    await waitFor(() => eventsNamed('tenancy.member.removed').length > 0);
    expect(eventsNamed('tenancy.member.removed')).toEqual([
      { name: 'tenancy.member.removed', payload: { orgId: org.id, userId: 'u-bob' } },
    ]);
  });

  test('a failed write emits nothing', async () => {
    const org = await svc.createOrg(testDb, { name: 'Acme', createdBy: 'u-alice' });
    await drain();
    received.length = 0;
    await testDb.delete(jobs);

    // Last owner: the removal is refused inside the transaction.
    expect((await call('DELETE', `/orgs/${org.id}/members/u-alice`, { user: alice })).status).toBe(
      409
    );
    // Already-used token: the acceptance is refused.
    const made = await call('POST', `/orgs/${org.id}/invites`, {
      user: alice,
      body: { email: 'bob@example.test' },
    });
    const [row] = await testDb.select().from(invites).where(eq(invites.id, made.body.data.id));
    await call('POST', '/invites/accept', { user: bob, body: { token: row.token } });
    await drain();
    received.length = 0;
    await testDb.delete(jobs);
    expect(
      (await call('POST', '/invites/accept', { user: bob, body: { token: row.token } })).status
    ).toBe(409);

    await drain();
    expect(await testDb.select().from(jobs)).toEqual([]);
    expect(received).toEqual([]);
  });

  test('createInvite enqueues the send job, and the worker mails the link', async () => {
    const org = await svc.createOrg(testDb, { name: 'Acme', createdBy: 'u-alice' });
    const made = await call('POST', `/orgs/${org.id}/invites`, {
      user: alice,
      body: { email: 'new@example.test' },
    });
    expect(made.status).toBe(200);
    const [row] = await testDb.select().from(invites).where(eq(invites.id, made.body.data.id));

    await waitFor(() => sentMail.length > 0);
    expect(sentMail).toHaveLength(1);
    expect(sentMail[0].to).toBe('new@example.test');
    expect(sentMail[0].subject).toContain('Acme');
    expect(sentMail[0].text).toContain(`${APP_URL}/invites/accept?token=${row.token}`);
    expect(sentMail[0].text).toContain('Alice');
  });

  test('an invite revoked before the worker runs sends nothing', async () => {
    const org = await svc.createOrg(testDb, { name: 'Acme', createdBy: 'u-alice' });
    const invite = await svc.createInvite(testDb, {
      orgId: org.id,
      email: 'gone@example.test',
      invitedBy: 'u-alice',
      ttlHours: 1,
    });
    await svc.revokeInvite(testDb, { orgId: org.id, inviteId: invite.id });
    await api.capabilities.queue!.enqueue('tenancy.send-invite', { inviteId: invite.id });
    await drain();
    expect(sentMail).toEqual([]);
    const [job] = await testDb.select().from(jobs).where(eq(jobs.name, 'tenancy.send-invite'));
    expect(job.status).toBe('done');
  });
});

describe('with a worker and no mailer', () => {
  const logged: Logged[] = [];

  beforeAll(async () => {
    worker = await boot({ process: 'worker', port: WORKER, logger: captureLogger(logged) });
  });
  afterAll(stop);

  test('the invite link is logged and nothing throws', async () => {
    const org = await svc.createOrg(testDb, { name: 'Acme', createdBy: 'u-alice' });
    const made = await call('POST', `/orgs/${org.id}/invites`, {
      user: alice,
      body: { email: 'new@example.test' },
    });
    const [row] = await testDb.select().from(invites).where(eq(invites.id, made.body.data.id));

    const line = await waitFor(() =>
      logged.find(l => l.level === 'info' && l.message.includes('new@example.test'))
    );
    expect(line.message).toContain(`${APP_URL}/invites/accept?token=${row.token}`);
    await drain();
    const [job] = await testDb.select().from(jobs).where(eq(jobs.name, 'tenancy.send-invite'));
    expect(job.status).toBe('done');
    expect(sentMail).toEqual([]);
  });
});

describe('without a worker', () => {
  test('writes still succeed and their events wait in the queue', async () => {
    const reply = await call('POST', '/orgs', { user: alice, body: { name: 'Acme' } });
    expect(reply.status).toBe(200);
    const rows = await testDb.select().from(jobs).where(eq(jobs.name, 'stack.event'));
    expect(rows.map(r => (r.payload as { name: string }).name)).toContain('tenancy.org.created');
    expect(
      await testDb.select().from(members).where(eq(members.orgId, reply.body.data.id))
    ).toHaveLength(1);
    // Nothing is processing, so nothing may be left for the next test to trip over.
    await testDb.delete(jobs);
  });
});
