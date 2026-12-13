import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import type { Stack } from '@morojs/stacks/kit';
import { subscriptions } from '@stack/db/schema/billing';
import * as svc from '../service.js';
import {
  boot,
  call as rawCall,
  clean,
  drain,
  handle,
  jobsNamed,
  received,
  signIn,
  testDb,
  waitFor,
} from './support.js';

const API = 36810;
const WORKER = 36811;
const call = (method: string, path: string, options?: Parameters<typeof rawCall>[3]) =>
  rawCall(API, method, path, options);

const alice = signIn('u-alice');
const user = { kind: 'user', id: 'u-alice' } as const;

let api: Stack;
let worker: Stack;

beforeAll(async () => {
  await testDb.select().from(subscriptions).limit(1);
  api = await boot({ process: 'api', port: API });
});

afterAll(async () => {
  await worker?.close();
  await api.close();
  await handle.close();
});

beforeEach(async () => {
  await worker?.close();
  await clean();
});

describe('subscribe, change plan, cancel, resume', () => {
  test('delivers exactly one billing.subscription.changed per change to a subscriber', async () => {
    worker = await boot({ process: 'worker', port: WORKER });

    await call('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    await call('POST', '/change-plan', { user: alice, body: { plan: 'team' } });
    await call('POST', '/cancel', { user: alice });
    await call('POST', '/resume', { user: alice });
    await waitFor(() => received.length >= 4);
    await drain();

    expect(received).toHaveLength(4);
    const seen = received.map(e => `${e.payload.plan}/${e.payload.status}`).sort();
    expect(seen).toEqual(['pro/active', 'team/active', 'team/active', 'team/active']);
    for (const e of received) {
      expect(e.payload).toEqual({
        subjectKind: 'user',
        subjectId: 'u-alice',
        plan: e.payload.plan,
        status: 'active',
      });
    }
    const invoices = await call('GET', '/invoices', { user: alice });
    expect(invoices.body.data.map((i: any) => i.amount).sort()).toEqual([2000, 5000]);
  });

  test('a change that fails emits nothing', async () => {
    worker = await boot({ process: 'worker', port: WORKER });
    await call('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    await waitFor(() => received.length === 1);
    await drain();

    for (const reply of [
      await call('POST', '/subscribe', { user: alice, body: { plan: 'team' } }),
      await call('POST', '/change-plan', { user: alice, body: { plan: 'pro' } }),
      await call('POST', '/change-plan', { user: alice, body: { plan: 'gold' } }),
      await call('POST', '/resume', { user: alice }),
    ]) {
      expect(reply.status).toBeGreaterThanOrEqual(400);
    }
    await drain();
    expect(received).toHaveLength(1);
    expect(await jobsNamed('stack.event')).toHaveLength(1);
    expect((await call('GET', '/subscription', { user: alice })).body.data.plan).toBe('pro');
  });
});

describe('the expiry job', () => {
  test('ends a subscription set to end whose period is over, and emits once', async () => {
    const sub = await svc.activateSubscription(testDb, user, {
      plan: 'pro',
      provider: 'mock',
      providerCustomerId: null,
      providerSubscriptionId: null,
      currentPeriodEnd: new Date(Date.now() - 60_000),
      invoice: null,
    });
    await testDb
      .update(subscriptions)
      .set({ cancelAtPeriodEnd: true })
      .where(eq(subscriptions.id, sub.id));
    const later = await svc.activateSubscription(
      testDb,
      { kind: 'user', id: 'u-later' },
      {
        plan: 'pro',
        provider: 'mock',
        providerCustomerId: null,
        providerSubscriptionId: null,
        currentPeriodEnd: new Date(Date.now() + 3_600_000),
        invoice: null,
      }
    );
    await testDb
      .update(subscriptions)
      .set({ cancelAtPeriodEnd: true })
      .where(eq(subscriptions.id, later.id));

    // A starting worker runs the tick it just missed, so the hourly job runs now.
    worker = await boot({ process: 'worker', port: WORKER });
    await waitFor(() => received.length >= 1);
    await drain();

    expect(received).toEqual([
      {
        name: 'billing.subscription.changed',
        payload: { subjectKind: 'user', subjectId: 'u-alice', plan: 'pro', status: 'canceled' },
      },
    ]);
    expect((await svc.getSubscription(testDb, user))?.status).toBe('canceled');
    expect((await svc.getSubscription(testDb, { kind: 'user', id: 'u-later' }))?.status).toBe(
      'active'
    );
    expect((await call('GET', '/subscription', { user: alice })).body.data.status).toBe('canceled');
  });
});
