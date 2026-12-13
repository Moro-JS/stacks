import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import type { Stack } from '@morojs/stacks/kit';
import { subscriptions } from '@stack/db/schema/billing';
import { boot, call, callModule, clean, handle, signIn, testDb } from './support.js';

const USER_PORT = 36820;
const ORG_PORT = 36821;
const alice = signIn('u-alice');
const bob = signIn('u-bob');

let userStack: Stack;
let orgStack: Stack;

beforeAll(async () => {
  await testDb.select().from(subscriptions).limit(1);
  userStack = await boot({ process: 'api', port: USER_PORT });
  orgStack = await boot({ process: 'api', port: ORG_PORT, tenant: true });
});

afterAll(async () => {
  await userStack.close();
  await orgStack.close();
  await handle.close();
});

beforeEach(clean);

describe('entitlements for a user', () => {
  test('require is 403 plan_required on free and 200 after subscribing to pro', async () => {
    const denied = await callModule(USER_PORT, 'gate', '/pro-only', { user: alice });
    expect(denied.status).toBe(403);
    expect(denied.body).toMatchObject({ success: false, code: 'plan_required' });

    await call(USER_PORT, 'POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    const allowed = await callModule(USER_PORT, 'gate', '/pro-only', { user: alice });
    expect(allowed.status).toBe(200);
    expect(allowed.body.data).toEqual({ ok: true });

    // Nothing is cached: the next request sees the change at once.
    await call(USER_PORT, 'POST', '/cancel', { user: alice });
    expect((await callModule(USER_PORT, 'gate', '/pro-only', { user: alice })).status).toBe(200);
    // Another user is unaffected.
    expect((await callModule(USER_PORT, 'gate', '/pro-only', { user: bob })).status).toBe(403);
  });

  test('plan, has and limit follow the subscription', async () => {
    const free = await callModule(USER_PORT, 'gate', '/plan', { user: alice });
    expect(free.body.data).toEqual({
      plan: 'free',
      apiAccess: false,
      seats: 1,
      projects: 1,
      unknown: null,
    });

    await call(USER_PORT, 'POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    expect((await callModule(USER_PORT, 'gate', '/plan', { user: alice })).body.data).toEqual({
      plan: 'pro',
      apiAccess: true,
      seats: 5,
      projects: null,
      unknown: null,
    });

    await call(USER_PORT, 'POST', '/change-plan', { user: alice, body: { plan: 'team' } });
    expect((await callModule(USER_PORT, 'gate', '/plan', { user: alice })).body.data.seats).toBe(
      25
    );
  });

  test('a canceled or incomplete subscription is the free plan', async () => {
    await call(USER_PORT, 'POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    for (const status of ['canceled', 'incomplete'] as const) {
      await testDb.update(subscriptions).set({ status });
      const reply = await callModule(USER_PORT, 'gate', '/plan', { user: alice });
      expect(reply.body.data.plan).toBe('free');
      expect((await callModule(USER_PORT, 'gate', '/pro-only', { user: alice })).status).toBe(403);
    }
  });

  test('a subscription for a plan no longer in the catalogue grants nothing', async () => {
    await call(USER_PORT, 'POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    await testDb.update(subscriptions).set({ plan: 'retired' });
    const reply = await callModule(USER_PORT, 'gate', '/plan', { user: alice });
    expect(reply.body.data).toMatchObject({ plan: 'free', apiAccess: false, seats: 1 });
  });

  test('a request nobody signed in for is on the free plan', async () => {
    const reply = await callModule(USER_PORT, 'gate', '/anonymous');
    expect(reply.body.data).toEqual({ plan: 'free' });
  });
});

describe('entitlements for an organisation', () => {
  const owner = (org: string) => ({ user: alice, org, role: 'owner' });

  test('follow the organisation the request is for', async () => {
    await call(ORG_PORT, 'POST', '/subscribe', { ...owner('org-1'), body: { plan: 'team' } });

    const inOrg1 = await callModule(ORG_PORT, 'gate', '/plan', owner('org-1'));
    expect(inOrg1.body.data).toMatchObject({ plan: 'team', apiAccess: true });
    // The same user, working in another organisation, is on that organisation's plan.
    const inOrg2 = await callModule(ORG_PORT, 'gate', '/plan', owner('org-2'));
    expect(inOrg2.body.data).toMatchObject({ plan: 'free', apiAccess: false });
    // A teammate of org-1 gets what org-1 pays for.
    const teammate = await callModule(ORG_PORT, 'gate', '/pro-only', {
      user: bob,
      org: 'org-1',
      role: 'member',
    });
    expect(teammate.status).toBe(200);
    // A user's own subscription id never leaks into the organisation: with no org, free.
    expect((await callModule(ORG_PORT, 'gate', '/plan', { user: alice })).body.data.plan).toBe(
      'free'
    );
  });
});
