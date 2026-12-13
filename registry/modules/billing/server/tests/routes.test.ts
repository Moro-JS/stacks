import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { jobs } from '@stack/db/schema/queue-db';
import { invoices, subscriptions, webhookEvents } from '@stack/db/schema/billing';
import {
  boot,
  call as rawCall,
  clean,
  handle,
  jobsNamed,
  signIn,
  testDb,
  type CallOptions,
} from './support.js';

const USER_PORT = 36800;
const ORG_PORT = 36801;
const BARE_PORT = 36802;
const userCall = (method: string, path: string, options?: CallOptions) =>
  rawCall(USER_PORT, method, path, options);
const orgCall = (method: string, path: string, options?: CallOptions) =>
  rawCall(ORG_PORT, method, path, options);

const alice = signIn('u-alice');
const bob = signIn('u-bob');

let userStack: Stack;
let orgStack: Stack;
let bareStack: Stack;

beforeAll(async () => {
  await testDb.select().from(subscriptions).limit(1);
  userStack = await boot({ process: 'api', port: USER_PORT });
  orgStack = await boot({ process: 'api', port: ORG_PORT, tenant: true });
  // A project whose role map grants nothing to `self`: nobody manages their own billing.
  bareStack = await boot({ process: 'api', port: BARE_PORT, roles: { owner: ['*'], user: [] } });
});

afterAll(async () => {
  await userStack.close();
  await orgStack.close();
  await bareStack.close();
  await handle.close();
});

beforeEach(clean);

const failure = (reply: { status: number; body: any }, status: number, code: string) => {
  expect(reply.status).toBe(status);
  expect(reply.body).toMatchObject({ success: false, code });
  expect(typeof reply.body.error).toBe('string');
};

describe('the plan catalogue', () => {
  test('is public', async () => {
    const reply = await userCall('GET', '/plans');
    expect(reply.status).toBe(200);
    expect(reply.body.data.map((p: any) => p.id)).toEqual(['free', 'pro', 'team']);
    expect(reply.body.data[1]).toMatchObject({
      nameKey: 'billing.plan.pro',
      priceCents: 2000,
      currency: 'usd',
    });
    expect(reply.body.data[1].features).toContain('api-access');
    expect(reply.body.data[1].limits).toEqual({ seats: 5, projects: null });
  });
});

describe('the configuration', () => {
  test('says mock mode has no payment page, to a reader only', async () => {
    const reply = await userCall('GET', '/config', { user: alice });
    expect(reply.body).toEqual({ success: true, data: { provider: 'mock', portal: false } });
    const member = { user: bob, org: 'org-1', role: 'member' };
    expect((await orgCall('GET', '/config', member)).status).toBe(200);
    failure(
      await orgCall('GET', '/config', { user: bob, org: 'org-1', role: 'nobody' }),
      403,
      'forbidden'
    );
  });
});

describe('authentication', () => {
  test.each([
    ['GET', '/config'],
    ['GET', '/subscription'],
    ['POST', '/subscribe'],
    ['POST', '/change-plan'],
    ['POST', '/cancel'],
    ['POST', '/resume'],
    ['GET', '/invoices'],
    ['POST', '/portal'],
  ])('%s %s without a session is 401', async (method, path) => {
    failure(
      await userCall(method, path, { body: method === 'GET' ? undefined : { plan: 'pro' } }),
      401,
      'unauthenticated'
    );
  });
});

describe('without tenancy the user is the subject', () => {
  test('no subscription is null, and the invoice list is empty', async () => {
    const sub = await userCall('GET', '/subscription', { user: alice });
    expect(sub.status).toBe(200);
    expect(sub.body).toEqual({ success: true, data: null });
    expect((await userCall('GET', '/invoices', { user: alice })).body.data).toEqual([]);
  });

  test('subscribing activates at once in mock mode and issues a paid invoice', async () => {
    const reply = await userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    expect(reply.status).toBe(200);
    expect(reply.body.data).toMatchObject({
      subjectKind: 'user',
      subjectId: 'u-alice',
      plan: 'pro',
      status: 'active',
      provider: 'mock',
      cancelAtPeriodEnd: false,
    });
    expect(typeof reply.body.data.currentPeriodEnd).toBe('string');

    const got = await userCall('GET', '/subscription', { user: alice });
    expect(got.body.data.id).toBe(reply.body.data.id);

    const list = await userCall('GET', '/invoices', { user: alice });
    expect(list.body.data).toHaveLength(1);
    expect(list.body.data[0]).toMatchObject({ amount: 2000, currency: 'usd', status: 'paid' });

    // Someone else sees none of it.
    expect((await userCall('GET', '/subscription', { user: bob })).body.data).toBeNull();
    expect((await userCall('GET', '/invoices', { user: bob })).body.data).toEqual([]);
  });

  test('change-plan, cancel and resume return the updated subscription', async () => {
    await userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    const changed = await userCall('POST', '/change-plan', { user: alice, body: { plan: 'team' } });
    expect(changed.body.data).toMatchObject({ plan: 'team', status: 'active' });
    const canceled = await userCall('POST', '/cancel', { user: alice });
    expect(canceled.body.data).toMatchObject({ plan: 'team', cancelAtPeriodEnd: true });
    const resumed = await userCall('POST', '/resume', { user: alice });
    expect(resumed.body.data.cancelAtPeriodEnd).toBe(false);
    const list = await userCall('GET', '/invoices', { user: alice });
    expect(list.body.data.map((i: any) => i.amount).sort()).toEqual([2000, 5000]);
  });

  test('bad requests are 400 or 409 with a code', async () => {
    failure(
      await userCall('POST', '/subscribe', { user: alice, body: {} }),
      400,
      'validation_failed'
    );
    failure(
      await userCall('POST', '/subscribe', { user: alice, body: { plan: 'gold' } }),
      400,
      'unknown_plan'
    );
    failure(
      await userCall('POST', '/subscribe', { user: alice, body: { plan: 'free' } }),
      400,
      'unknown_plan'
    );
    failure(
      await userCall('POST', '/change-plan', { user: alice, body: { plan: 'team' } }),
      400,
      'not_subscribed'
    );
    failure(await userCall('POST', '/cancel', { user: alice }), 400, 'not_subscribed');
    failure(await userCall('POST', '/resume', { user: alice }), 400, 'not_subscribed');

    await userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    failure(
      await userCall('POST', '/subscribe', { user: alice, body: { plan: 'team' } }),
      409,
      'already_subscribed'
    );
    failure(
      await userCall('POST', '/change-plan', { user: alice, body: { plan: 'pro' } }),
      400,
      'same_plan'
    );
    failure(
      await userCall('POST', '/change-plan', { user: alice, body: { plan: 'gold' } }),
      400,
      'unknown_plan'
    );
    failure(await userCall('POST', '/resume', { user: alice }), 409, 'not_canceling');
    await userCall('POST', '/cancel', { user: alice });
    failure(await userCall('POST', '/cancel', { user: alice }), 409, 'already_canceling');
  });

  test('the portal is not available in mock mode', async () => {
    failure(await userCall('POST', '/portal', { user: alice }), 400, 'not_available');
    await userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    failure(await userCall('POST', '/portal', { user: alice }), 400, 'not_available');
  });

  test('the webhook is not accepted in mock mode and stores nothing', async () => {
    const reply = await fetch(`http://127.0.0.1:${USER_PORT}/api/billing/webhook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"id":"evt_1"}',
    });
    expect(reply.status).toBe(400);
    expect((await reply.json()).code).toBe('not_available');
    expect(await testDb.select().from(webhookEvents)).toHaveLength(0);
  });

  test('two concurrent subscribes for one subject leave exactly one subscription', async () => {
    const replies = await Promise.all([
      userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } }),
      userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } }),
    ]);
    expect(replies.map(r => r.status).sort()).toEqual([200, 409]);
    expect(await testDb.select().from(subscriptions)).toHaveLength(1);
    expect(await testDb.select().from(invoices)).toHaveLength(1);
    // One change, one event job.
    expect(await jobsNamed('stack.event')).toHaveLength(1);
  });
});

describe('without tenancy the person holds the role self', () => {
  test('self is what lets a signed-in user manage their own billing', async () => {
    const bare = (method: string, path: string, options?: CallOptions) =>
      rawCall(BARE_PORT, method, path, options);
    failure(await bare('GET', '/subscription', { user: alice }), 403, 'forbidden');
    failure(
      await bare('POST', '/subscribe', { user: alice, body: { plan: 'pro' } }),
      403,
      'forbidden'
    );
    expect(
      (await userCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } })).status
    ).toBe(200);
  });
});

describe('with tenancy the organisation is the subject', () => {
  const asOwner = (org: string, extra: CallOptions = {}): CallOptions => ({
    user: alice,
    org,
    role: 'owner',
    ...extra,
  });

  test('a subscription belongs to the organisation, not to the caller', async () => {
    const reply = await orgCall('POST', '/subscribe', asOwner('org-1', { body: { plan: 'pro' } }));
    expect(reply.body.data).toMatchObject({ subjectKind: 'org', subjectId: 'org-1' });

    // The same user in another organisation, and another user in the first, see what is theirs.
    expect((await orgCall('GET', '/subscription', asOwner('org-2'))).body.data).toBeNull();
    const teammate = await orgCall('GET', '/subscription', {
      user: bob,
      org: 'org-1',
      role: 'member',
    });
    expect(teammate.body.data.plan).toBe('pro');
    expect(
      (await orgCall('GET', '/invoices', { user: bob, org: 'org-1', role: 'member' })).body.data
    ).toHaveLength(1);
  });

  test('the subject cannot be chosen from the body or the query', async () => {
    const reply = await orgCall(
      'POST',
      '/subscribe',
      asOwner('org-1', {
        body: { plan: 'pro', subjectId: 'org-2', subjectKind: 'org', orgId: 'org-2' },
        query: '?orgId=org-2&subjectId=org-2',
      })
    );
    expect(reply.status).toBe(200);
    expect(reply.body.data.subjectId).toBe('org-1');
    const rows = await testDb.select().from(subscriptions);
    expect(rows.map(r => r.subjectId)).toEqual(['org-1']);
    expect(
      (await orgCall('GET', '/subscription', asOwner('org-1', { query: '?orgId=org-2' }))).body.data
        .subjectId
    ).toBe('org-1');
  });

  test('a member can read but not manage', async () => {
    await orgCall('POST', '/subscribe', asOwner('org-1', { body: { plan: 'pro' } }));
    const member = { user: bob, org: 'org-1', role: 'member' };
    expect((await orgCall('GET', '/subscription', member)).status).toBe(200);
    expect((await orgCall('GET', '/invoices', member)).status).toBe(200);
    for (const [path, body] of [
      ['/subscribe', { plan: 'team' }],
      ['/change-plan', { plan: 'team' }],
      ['/cancel', undefined],
      ['/resume', undefined],
      ['/portal', undefined],
    ] as const) {
      failure(await orgCall('POST', path, { ...member, body }), 403, 'forbidden');
    }
    expect((await testDb.select().from(subscriptions))[0]).toMatchObject({
      plan: 'pro',
      cancelAtPeriodEnd: false,
    });
  });

  test('an admin manages the organisation billing; self grants nothing inside an organisation', async () => {
    const admin = { user: bob, org: 'org-1', role: 'admin' };
    const reply = await orgCall('POST', '/subscribe', { ...admin, body: { plan: 'pro' } });
    expect(reply.status).toBe(200);
    expect((await orgCall('POST', '/cancel', admin)).body.data.cancelAtPeriodEnd).toBe(true);
    // Whoever holds `self` has no organisation to hold it in; if one did, it must not count.
    failure(
      await orgCall('GET', '/subscription', { user: bob, org: 'org-1', role: 'self' }),
      403,
      'forbidden'
    );
  });

  test('a request that is for no organisation cannot bill anyone', async () => {
    failure(
      await orgCall('POST', '/subscribe', { user: alice, body: { plan: 'pro' } }),
      403,
      'forbidden'
    );
    failure(await orgCall('GET', '/subscription', { user: alice }), 403, 'forbidden');
    expect(await testDb.select().from(subscriptions)).toHaveLength(0);
  });

  test('every state change queues exactly one event, and a refused one queues none', async () => {
    await orgCall('POST', '/subscribe', asOwner('org-1', { body: { plan: 'pro' } }));
    expect(await jobsNamed('stack.event')).toHaveLength(1);
    await orgCall('POST', '/subscribe', asOwner('org-1', { body: { plan: 'team' } }));
    await orgCall('POST', '/change-plan', asOwner('org-1', { body: { plan: 'pro' } }));
    await orgCall('POST', '/resume', asOwner('org-1'));
    await orgCall('POST', '/change-plan', asOwner('org-1', { body: { plan: 'gold' } }));
    expect(await jobsNamed('stack.event')).toHaveLength(1);
    await testDb.delete(jobs);
  });
});
