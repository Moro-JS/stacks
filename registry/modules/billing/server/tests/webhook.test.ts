import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import type { Stack } from '@morojs/stacks/kit';
import { jobs } from '@stack/db/schema/queue-db';
import { invoices, subscriptions, webhookEvents } from '@stack/db/schema/billing';
import {
  boot,
  call as rawCall,
  callModule,
  captureLogger,
  clean,
  createFakeStripe,
  drain,
  handle,
  jobsNamed,
  postWebhook,
  received,
  sign,
  signIn,
  testDb,
  waitFor,
  type FakeStripe,
  type Logged,
} from './support.js';

const API = 36830;
const WORKER = 36831;
const BOOT_FAIL = 36832;
const call = (method: string, path: string, options?: Parameters<typeof rawCall>[3]) =>
  rawCall(API, method, path, options);

const alice = signIn('u-alice', 'alice@example.test');
const fake: FakeStripe = createFakeStripe();

let api: Stack;
let worker: Stack;

beforeAll(async () => {
  await testDb.select().from(subscriptions).limit(1);
  api = await boot({ process: 'api', port: API, stripe: fake });
  worker = await boot({ process: 'worker', port: WORKER, stripe: fake });
});

afterAll(async () => {
  await worker.close();
  await api.close();
  await handle.close();
});

// Events still being delivered must not leak into the next test's count.
afterEach(drain);

beforeEach(async () => {
  await clean();
  fake.calls.length = 0;
  fake.payloads.length = 0;
});

const event = (
  id: string,
  type: string,
  object: Record<string, unknown>,
  created = 1_800_000_000
) => JSON.stringify({ id, type, created, data: { object } });

const checkoutCompleted = (id = 'evt_checkout') =>
  event(id, 'checkout.session.completed', {
    mode: 'subscription',
    customer: 'cus_1',
    subscription: 'sub_1',
    metadata: { subjectKind: 'user', subjectId: 'u-alice', plan: 'pro' },
  });

const subscriptionUpdated = (id: string, extra: Record<string, unknown> = {}, created?: number) =>
  event(
    id,
    'customer.subscription.updated',
    {
      id: 'sub_1',
      status: 'active',
      cancel_at_period_end: false,
      current_period_end: 1_900_000_000,
      metadata: { plan: 'pro' },
      items: { data: [{ price: { id: 'price_pro' } }] },
      ...extra,
    },
    created
  );

/** Posts a signed event and lets the worker finish it. */
async function deliver(body: string) {
  const reply = await postWebhook(API, body);
  await drain();
  return reply;
}

const subscription = async () => (await testDb.select().from(subscriptions))[0];

describe('subscribing through Stripe', () => {
  test('the configuration says Stripe has a portal', async () => {
    const reply = await call('GET', '/config', { user: alice });
    expect(reply.body.data).toEqual({ provider: 'stripe', portal: true });
  });

  test('returns a checkout URL, carries the subject in metadata and changes nothing yet', async () => {
    const reply = await call('POST', '/subscribe', { user: alice, body: { plan: 'pro' } });
    expect(reply.status).toBe(200);
    expect(reply.body.data).toEqual({ checkoutUrl: 'https://checkout.test/session/cs_1' });

    const [name, params] = fake.calls[0] as [string, any];
    expect(name).toBe('checkout.sessions.create');
    expect(params).toMatchObject({
      mode: 'subscription',
      line_items: [{ price: 'price_pro', quantity: 1 }],
      customer_email: 'alice@example.test',
      metadata: { subjectKind: 'user', subjectId: 'u-alice', plan: 'pro' },
      success_url: 'http://app.test/settings/billing?checkout=success',
      cancel_url: 'http://app.test/settings/billing?checkout=cancelled',
    });
    expect(await testDb.select().from(subscriptions)).toHaveLength(0);
    expect(received).toHaveLength(0);
  });
});

describe('the webhook', () => {
  test('a valid signed event is stored once and processed by the worker', async () => {
    const reply = await deliver(checkoutCompleted());
    expect(reply).toEqual({ status: 200, body: { success: true, data: { received: true } } });

    const stored = await testDb.select().from(webhookEvents);
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      providerEventId: 'evt_checkout',
      type: 'checkout.completed',
    });
    expect(stored[0]!.processedAt).toBeInstanceOf(Date);
    expect(await jobsNamed('billing.process-webhook')).toHaveLength(1);

    expect(await subscription()).toMatchObject({
      subjectKind: 'user',
      subjectId: 'u-alice',
      plan: 'pro',
      status: 'active',
      provider: 'stripe',
      providerCustomerId: 'cus_1',
      providerSubscriptionId: 'sub_1',
    });
    await waitFor(() => received.length === 1);
    expect(received[0]!.payload).toEqual({
      subjectKind: 'user',
      subjectId: 'u-alice',
      plan: 'pro',
      status: 'active',
    });
    // The plan now gates features.
    expect((await callModule(API, 'gate', '/pro-only', { user: alice })).status).toBe(200);
  });

  test('a duplicate delivery is a 200 that changes nothing', async () => {
    const body = checkoutCompleted();
    await deliver(body);
    await waitFor(() => received.length === 1);
    const before = await subscription();

    const again = await deliver(body);
    expect(again.status).toBe(200);
    expect(again.body.data).toEqual({ received: true });
    await deliver(body);

    expect(await testDb.select().from(webhookEvents)).toHaveLength(1);
    expect(await jobsNamed('billing.process-webhook')).toHaveLength(1);
    expect(await subscription()).toEqual(before);
    expect(received).toHaveLength(1);
  });

  test('concurrent deliveries of one event store and process it once', async () => {
    const body = checkoutCompleted();
    const replies = await Promise.all(Array.from({ length: 5 }, () => postWebhook(API, body)));
    expect(replies.every(r => r.status === 200)).toBe(true);
    await drain();
    expect(await testDb.select().from(webhookEvents)).toHaveLength(1);
    expect(await jobsNamed('billing.process-webhook')).toHaveLength(1);
    await waitFor(() => received.length === 1);
    expect(await testDb.select().from(subscriptions)).toHaveLength(1);
  });

  test('a bad signature is a 400 and stores nothing', async () => {
    const body = checkoutCompleted();
    for (const signature of [sign(body, 'another-secret'), 'garbage', null]) {
      const reply = await postWebhook(API, body, { signature });
      expect(reply.status).toBe(400);
      expect(reply.body).toMatchObject({ success: false, code: 'invalid_signature' });
    }
    // Signed for different bytes than were sent.
    const tampered = await postWebhook(API, body, { signature: sign(body + ' ') });
    expect(tampered.status).toBe(400);
    expect(await testDb.select().from(webhookEvents)).toHaveLength(0);
    expect(await jobsNamed('billing.process-webhook')).toHaveLength(0);
    expect(await testDb.select().from(subscriptions)).toHaveLength(0);
  });

  test('a body without bytes is a 400', async () => {
    const reply = await postWebhook(API, '', { signature: 'x' });
    expect(reply.status).toBe(400);
  });

  test('the handler verifies the exact bytes received, not a re-serialised body', async () => {
    // Unusual spacing, key order and non-ASCII text: parsing and re-serialising would change
    // every one of these, and the signature (and the assertion below) would then fail.
    const body =
      '{ "type" : "customer.updated",\n  "id":"evt_raw",  "note": "café ✓ 🚀",\n "data":{"object":{}}  }';
    const bytes = Buffer.from(body, 'utf8');
    for (const contentType of ['application/json', 'application/json; charset=utf-8']) {
      fake.payloads.length = 0;
      const reply = await postWebhook(API, bytes, { contentType });
      expect(reply.status).toBe(200);
      expect(fake.payloads).toHaveLength(1);
      expect(fake.payloads[0]!.equals(bytes)).toBe(true);
    }
    // An event billing has no use for is acknowledged and not stored.
    expect(await testDb.select().from(webhookEvents)).toHaveLength(0);
  });

  test('updates, invoices and deletion drive the subscription, and each change emits once', async () => {
    await deliver(checkoutCompleted());
    await waitFor(() => received.length === 1);

    // Renewal with the same plan and status: stored, nothing to announce.
    await deliver(subscriptionUpdated('evt_u1'));
    expect((await subscription())!.currentPeriodEnd?.getTime()).toBe(1_900_000_000_000);
    expect(received).toHaveLength(1);

    // The customer cancels in the portal: the plan runs to the period end.
    await deliver(subscriptionUpdated('evt_u2', { cancel_at_period_end: true }));
    await waitFor(() => received.length === 2);
    expect((await subscription())!.cancelAtPeriodEnd).toBe(true);

    // A price swap changes the plan.
    await deliver(
      subscriptionUpdated('evt_u3', {
        cancel_at_period_end: true,
        metadata: {},
        items: { data: [{ price: { id: 'price_team' } }] },
      })
    );
    await waitFor(() => received.length === 3);
    expect((await subscription())!.plan).toBe('team');

    const invoice = (id: string, type: string, extra: Record<string, unknown> = {}) =>
      event(id, type, {
        id: 'in_1',
        subscription: 'sub_1',
        currency: 'USD',
        amount_paid: 5000,
        amount_due: 5000,
        hosted_invoice_url: 'https://pay.test/in_1',
        created: 1_800_000_000,
        ...extra,
      });
    await deliver(invoice('evt_i1', 'invoice.payment_failed', { amount_paid: 0 }));
    await deliver(invoice('evt_i2', 'invoice.paid'));
    const list = await call('GET', '/invoices', { user: alice });
    expect(list.body.data).toEqual([
      {
        id: expect.any(String),
        amount: 5000,
        currency: 'usd',
        status: 'paid',
        hostedUrl: 'https://pay.test/in_1',
        issuedAt: new Date(1_800_000_000_000).toISOString(),
      },
    ]);
    expect(await testDb.select().from(invoices)).toHaveLength(1);

    await deliver(event('evt_d', 'customer.subscription.deleted', { id: 'sub_1' }));
    await waitFor(() => received.length === 4);
    expect(received[3]!.payload).toMatchObject({ plan: 'team', status: 'canceled' });
    expect((await callModule(API, 'gate', '/plan', { user: alice })).body.data.plan).toBe('free');
  });

  test('an event for a subscription it has not seen is retried and applies once it exists', async () => {
    await postWebhook(API, subscriptionUpdated('evt_early', { id: 'sub_1' }));
    // The first attempt fails and the queue schedules a retry.
    await waitFor(async () => {
      const [job] = await testDb.select().from(jobs);
      return job?.lastError ? job : undefined;
    });
    expect(await testDb.select().from(subscriptions)).toHaveLength(0);
    const [stored] = await testDb.select().from(webhookEvents);
    expect(stored!.processedAt).toBeNull();
    // The checkout event arrives; the queue's retry of the early one then succeeds.
    await postWebhook(API, checkoutCompleted());
    await waitFor(async () => {
      const rows = await testDb.select().from(webhookEvents);
      return rows.length === 2 && rows.every(r => r.processedAt !== null);
    }, 30_000);
  }, 40_000);
});

describe('out-of-order delivery', () => {
  test('a stale event arriving late changes nothing and emits nothing', async () => {
    await deliver(checkoutCompleted());
    await waitFor(() => received.length === 1);

    // The newer event (cancellation) arrives first, then an older one that undoes it.
    const newer = subscriptionUpdated('evt_new', { cancel_at_period_end: true }, 1_800_000_200);
    await deliver(newer);
    await waitFor(() => received.length === 2);
    const older = await deliver(
      subscriptionUpdated('evt_old', { cancel_at_period_end: false }, 1_800_000_100)
    );
    expect(older.status).toBe(200);

    expect((await subscription())!.cancelAtPeriodEnd).toBe(true);
    const rows = await testDb.select().from(webhookEvents);
    expect(rows).toHaveLength(3);
    expect(rows.every(r => r.processedAt !== null)).toBe(true);

    // Redelivering the newest, and an older event again, still change nothing.
    await deliver(newer);
    await deliver(subscriptionUpdated('evt_old', { cancel_at_period_end: false }, 1_800_000_100));
    expect((await subscription())!.cancelAtPeriodEnd).toBe(true);
    expect(received).toHaveLength(2);
  });
});

describe('an event whose subscription never appears', () => {
  test('is retried a bounded number of times and then fails with a message saying so', async () => {
    await postWebhook(API, subscriptionUpdated('evt_orphan'));
    await waitFor(async () => {
      const [job] = await testDb.select().from(jobs);
      return job?.lastError ? job : undefined;
    });
    // Skip the backoff: the next claim is the last attempt the job is allowed.
    const [job] = await testDb.select().from(jobs);
    expect(job!.maxAttempts).toBe(6);
    await testDb
      .update(jobs)
      .set({ attempts: job!.maxAttempts - 1, runAt: new Date(Date.now() - 1000) })
      .where(eq(jobs.id, job!.id));
    const failed = await waitFor(async () => {
      const [row] = await testDb.select().from(jobs);
      return row?.status === 'failed' ? row : undefined;
    });
    expect(failed.lastError).toMatch(/giving up/i);
    expect(failed.lastError).toMatch(/never arrived/);
    const [stored] = await testDb.select().from(webhookEvents);
    expect(stored!.processedAt).toBeNull();
    expect(received).toHaveLength(0);
  }, 30_000);
});

describe('managing a Stripe subscription', () => {
  beforeEach(async () => {
    await deliver(checkoutCompleted());
    await waitFor(() => received.length === 1);
  });

  test('change-plan, cancel and resume call Stripe and update the subscription', async () => {
    const changed = await call('POST', '/change-plan', { user: alice, body: { plan: 'team' } });
    expect(changed.body.data.plan).toBe('team');
    expect(fake.calls).toContainEqual([
      'subscriptions.update',
      expect.objectContaining({
        id: 'sub_1',
        items: [{ id: 'si_1', price: 'price_team' }],
        proration_behavior: 'create_prorations',
      }),
    ]);

    const canceled = await call('POST', '/cancel', { user: alice });
    expect(canceled.body.data.cancelAtPeriodEnd).toBe(true);
    expect(fake.calls).toContainEqual([
      'subscriptions.update',
      { id: 'sub_1', cancel_at_period_end: true },
    ]);
    const resumed = await call('POST', '/resume', { user: alice });
    expect(resumed.body.data.cancelAtPeriodEnd).toBe(false);
    expect(fake.calls).toContainEqual([
      'subscriptions.update',
      { id: 'sub_1', cancel_at_period_end: false },
    ]);
    await waitFor(() => received.length === 4);
    // Stripe sends no synchronous invoice; those arrive by webhook.
    expect(await testDb.select().from(invoices)).toHaveLength(0);
  });

  test('the portal returns a Stripe session for the stored customer', async () => {
    const reply = await call('POST', '/portal', { user: alice });
    expect(reply.body.data).toEqual({ url: 'https://portal.test/session/bps_1' });
    expect(fake.calls[0]).toEqual([
      'billingPortal.sessions.create',
      { customer: 'cus_1', return_url: 'http://app.test/settings/billing' },
    ]);
  });

  test('subscribing again is a conflict and never reaches Stripe', async () => {
    fake.calls.length = 0;
    const reply = await call('POST', '/subscribe', { user: alice, body: { plan: 'team' } });
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe('already_subscribed');
    expect(fake.calls).toHaveLength(0);
  });

  test('a subscription made in mock mode is not driven through Stripe', async () => {
    await testDb.update(subscriptions).set({ provider: 'mock' });
    const reply = await call('POST', '/cancel', { user: alice });
    expect(reply.status).toBe(409);
    expect(reply.body.code).toBe('provider_mismatch');
    expect(fake.calls).toHaveLength(0);
  });
});

describe('Stripe configuration', () => {
  const bootWith = (env: Record<string, string | undefined>, logs: Logged[] = []) =>
    boot({
      process: 'api',
      port: BOOT_FAIL,
      stripe: fake,
      env,
      logger: captureLogger(logs),
    });

  test('a missing secret key is a boot error naming it', async () => {
    await expect(bootWith({ STRIPE_SECRET_KEY: '' })).rejects.toThrow(/STRIPE_SECRET_KEY/);
  });

  test('a missing webhook secret is a boot error naming it', async () => {
    await expect(bootWith({ STRIPE_WEBHOOK_SECRET: '' })).rejects.toThrow(/STRIPE_WEBHOOK_SECRET/);
  });

  test('an unknown provider is a boot error', async () => {
    await expect(bootWith({ BILLING_PROVIDER: 'paypal' })).rejects.toThrow(/BILLING_PROVIDER/);
  });

  test('a plan without a price is logged, and cannot be sold', async () => {
    const logs: Logged[] = [];
    const stack = await bootWith({ BILLING_STRIPE_PRICE_TEAM: '' }, logs);
    try {
      expect(logs.some(l => l.level === 'warn' && l.message.includes('"team"'))).toBe(true);
      const reply = await rawCall(BOOT_FAIL, 'POST', '/subscribe', {
        user: alice,
        body: { plan: 'team' },
      });
      expect(reply.status).toBe(500);
      expect(reply.body.code).toBe('internal');
    } finally {
      await stack.close();
    }
  });
});
