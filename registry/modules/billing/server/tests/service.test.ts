import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { eq } from '@stack/db';
import { invoices, subscriptions, webhookEvents } from '@stack/db/schema/billing';
import { FREE_PLAN, createCatalog, plans } from '../plans.js';
import type { BillingEvent, InvoiceDraft, Subject } from '../provider.js';
import * as svc from '../service.js';
import { clean, handle, testDb } from './support.js';

const catalog = createCatalog(plans);
const getPlan = catalog.getPlan;
const planHasFeature = catalog.hasFeature;
const planLimit = catalog.limit;

const user: Subject = { kind: 'user', id: 'u-1' };
const org: Subject = { kind: 'org', id: 'o-1' };

const paid = (amount: number): InvoiceDraft => ({
  amount,
  currency: 'usd',
  status: 'paid',
  providerInvoiceId: null,
  hostedUrl: null,
  issuedAt: new Date(),
});

const activate = (subject: Subject, plan = 'pro', inTx?: svc.InTx<svc.Subscription>) =>
  svc.activateSubscription(
    testDb,
    subject,
    {
      plan,
      provider: 'mock',
      providerCustomerId: null,
      providerSubscriptionId: null,
      currentPeriodEnd: new Date(Date.now() + 86_400_000),
      invoice: paid(2000),
    },
    inTx
  );

const rows = () => testDb.select().from(subscriptions);

afterAll(() => handle.close());
beforeEach(clean);

describe('plan catalog', () => {
  test('has free, pro and team with prices, features and limits', () => {
    expect(plans.map(p => p.id)).toEqual(['free', 'pro', 'team']);
    expect(getPlan('pro')).toMatchObject({ priceCents: 2000, currency: 'usd' });
    expect(getPlan('nope')).toBeNull();
    expect(plans[0]!.priceCents).toBe(0);
    for (const plan of plans) expect(plan.nameKey).toMatch(/^billing\./);
  });

  test('looks up features and limits, with null for unlimited or unnamed', () => {
    expect(planHasFeature('pro', 'api-access')).toBe(true);
    expect(planHasFeature('free', 'api-access')).toBe(false);
    expect(planHasFeature('team', 'priority-support')).toBe(true);
    expect(planLimit('free', 'seats')).toBe(1);
    expect(planLimit('pro', 'projects')).toBeNull();
    expect(planLimit('pro', 'nope')).toBeNull();
    expect(planLimit('missing', 'seats')).toBeNull();
  });
});

describe('subscriptions', () => {
  test('a subject with nothing has no subscription and the free plan', async () => {
    expect(await svc.getSubscription(testDb, user)).toBeNull();
    expect(await svc.effectivePlan(testDb, user)).toBe(FREE_PLAN);
  });

  test('activating creates an active subscription and a paid invoice', async () => {
    const sub = await activate(user);
    expect(sub).toMatchObject({
      subjectKind: 'user',
      subjectId: 'u-1',
      plan: 'pro',
      status: 'active',
      provider: 'mock',
      cancelAtPeriodEnd: false,
    });
    expect(await svc.effectivePlan(testDb, user)).toBe('pro');
    const list = await svc.listInvoices(testDb, user);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ amount: 2000, currency: 'usd', status: 'paid' });
  });

  test('a user and an organization with the same id are different subjects', async () => {
    await activate({ kind: 'user', id: 'same' }, 'pro');
    expect(await svc.effectivePlan(testDb, { kind: 'org', id: 'same' })).toBe(FREE_PLAN);
    await activate({ kind: 'org', id: 'same' }, 'team');
    expect(await rows()).toHaveLength(2);
  });

  test('subscribing again while live is refused and issues no second invoice', async () => {
    await activate(user);
    await expect(activate(user, 'team')).rejects.toMatchObject({ code: 'ALREADY_SUBSCRIBED' });
    expect(await svc.listInvoices(testDb, user)).toHaveLength(1);
    expect((await svc.getSubscription(testDb, user))?.plan).toBe('pro');
  });

  test('a subscription that ended can be replaced in the same row', async () => {
    const first = await activate(user);
    await testDb
      .update(subscriptions)
      .set({ status: 'canceled' })
      .where(eq(subscriptions.id, first.id));
    expect(await svc.effectivePlan(testDb, user)).toBe(FREE_PLAN);
    const second = await activate(user, 'team');
    expect(second.id).toBe(first.id);
    expect(second).toMatchObject({ plan: 'team', status: 'active' });
    expect(await rows()).toHaveLength(1);
  });

  test('past_due and trialing still grant the plan; incomplete and canceled do not', async () => {
    const sub = await activate(user);
    for (const [status, plan] of [
      ['past_due', 'pro'],
      ['trialing', 'pro'],
      ['incomplete', FREE_PLAN],
      ['canceled', FREE_PLAN],
    ] as const) {
      await testDb.update(subscriptions).set({ status }).where(eq(subscriptions.id, sub.id));
      expect(await svc.effectivePlan(testDb, user)).toBe(plan);
    }
  });

  test('a subscription set to end stops granting its plan once the period is over', async () => {
    const sub = await activate(user);
    await testDb
      .update(subscriptions)
      .set({ cancelAtPeriodEnd: true, currentPeriodEnd: new Date(Date.now() + 60_000) })
      .where(eq(subscriptions.id, sub.id));
    expect(await svc.effectivePlan(testDb, user)).toBe('pro');
    await testDb
      .update(subscriptions)
      .set({ currentPeriodEnd: new Date(Date.now() - 60_000) })
      .where(eq(subscriptions.id, sub.id));
    expect(await svc.effectivePlan(testDb, user)).toBe(FREE_PLAN);
  });

  test('changing the plan updates it and invoices the new price', async () => {
    await activate(user);
    const sub = await svc.changePlan(testDb, user, { plan: 'team', invoice: paid(5000) });
    expect(sub.plan).toBe('team');
    const amounts = (await svc.listInvoices(testDb, user)).map(i => i.amount).sort();
    expect(amounts).toEqual([2000, 5000]);
  });

  test('changing needs a live subscription and a different plan', async () => {
    await expect(
      svc.changePlan(testDb, user, { plan: 'team', invoice: null })
    ).rejects.toMatchObject({ code: 'NO_SUBSCRIPTION' });
    await activate(user);
    await expect(
      svc.changePlan(testDb, user, { plan: 'pro', invoice: null })
    ).rejects.toMatchObject({ code: 'SAME_PLAN' });
  });

  test('cancel keeps the plan until the period ends, and resume undoes it', async () => {
    await activate(user);
    const canceling = await svc.setCancelAtPeriodEnd(testDb, user, true);
    expect(canceling).toMatchObject({ cancelAtPeriodEnd: true, status: 'active' });
    await expect(svc.setCancelAtPeriodEnd(testDb, user, true)).rejects.toMatchObject({
      code: 'ALREADY_CANCELING',
    });
    const resumed = await svc.setCancelAtPeriodEnd(testDb, user, false);
    expect(resumed.cancelAtPeriodEnd).toBe(false);
    await expect(svc.setCancelAtPeriodEnd(testDb, user, false)).rejects.toMatchObject({
      code: 'NOT_CANCELING',
    });
  });

  test('the in-transaction hook runs with the row, and a throw rolls the write back', async () => {
    const seen: string[] = [];
    await activate(org, 'pro', async (_tx, sub) => {
      seen.push(sub.plan);
    });
    expect(seen).toEqual(['pro']);

    await expect(
      activate(user, 'pro', async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await svc.getSubscription(testDb, user)).toBeNull();
    expect(await svc.listInvoices(testDb, user)).toHaveLength(0);
  });

  test('concurrent activations for one subject leave one row, one invoice and one winner', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, (_, i) => activate(user, i % 2 ? 'team' : 'pro'))
    );
    expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ code: 'ALREADY_SUBSCRIBED' });
    }
    expect(await rows()).toHaveLength(1);
    expect(await svc.listInvoices(testDb, user)).toHaveLength(1);
  });
});

describe('expiry', () => {
  const setEnd = (id: string, end: Date, cancel = true) =>
    testDb
      .update(subscriptions)
      .set({ cancelAtPeriodEnd: cancel, currentPeriodEnd: end })
      .where(eq(subscriptions.id, id));

  test('ends only subscriptions set to end whose period is over, and reports each', async () => {
    const past = await activate({ kind: 'user', id: 'past' });
    const future = await activate({ kind: 'user', id: 'future' });
    const keeps = await activate({ kind: 'user', id: 'keeps' });
    await setEnd(past.id, new Date(Date.now() - 60_000));
    await setEnd(future.id, new Date(Date.now() + 3_600_000));
    await setEnd(keeps.id, new Date(Date.now() - 60_000), false);

    const ended: string[] = [];
    const count = await svc.expireSubscriptions(testDb, async (_tx, sub) => {
      ended.push(sub.subjectId);
    });
    expect(count).toBe(1);
    expect(ended).toEqual(['past']);

    const byId = new Map((await rows()).map(r => [r.subjectId, r]));
    expect(byId.get('past')).toMatchObject({ status: 'canceled', cancelAtPeriodEnd: false });
    expect(byId.get('future')?.status).toBe('active');
    expect(byId.get('keeps')?.status).toBe('active');
    // A second run finds nothing: each subscription ends once.
    expect(await svc.expireSubscriptions(testDb)).toBe(0);
  });
});

// Event creation times, in seconds after a fixed start.
const T = (seconds: number): string => new Date(Date.UTC(2031, 0, 1, 0, 0, seconds)).toISOString();

describe('webhook events', () => {
  const checkout = (id = 'evt_1', createdAt = T(0)): BillingEvent => ({
    id,
    createdAt,
    type: 'checkout.completed',
    subjectKind: 'user',
    subjectId: 'u-1',
    plan: 'pro',
    providerCustomerId: 'cus_1',
    providerSubscriptionId: 'sub_1',
  });

  const store = async (event: BillingEvent) => {
    let id = '';
    const result = await svc.storeWebhookEvent(testDb, event, async (_tx, row) => {
      id = row.id;
    });
    return { ...result, id };
  };

  test('an event is stored once, and the hook runs only for the delivery that stored it', async () => {
    const first = await store(checkout());
    const again = await store(checkout());
    expect(first.stored).toBe(true);
    expect(again).toMatchObject({ stored: false, id: '' });
    expect(await testDb.select().from(webhookEvents)).toHaveLength(1);
  });

  test('concurrent deliveries of one event store it once', async () => {
    let hooks = 0;
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        svc.storeWebhookEvent(testDb, checkout(), async () => {
          hooks++;
        })
      )
    );
    expect(results.filter(r => r.stored)).toHaveLength(1);
    expect(hooks).toBe(1);
  });

  test('checkout.completed creates the subscription once, however often it is processed', async () => {
    const { id } = await store(checkout());
    const changed: string[] = [];
    const hook: svc.InTx<svc.Subscription> = async (_tx, sub) => {
      changed.push(sub.plan);
    };
    expect(await svc.processWebhookEvent(testDb, id, hook)).toBe('processed');
    expect(await svc.processWebhookEvent(testDb, id, hook)).toBe('skipped');
    expect(changed).toEqual(['pro']);
    expect(await rows()).toMatchObject([
      {
        provider: 'stripe',
        providerCustomerId: 'cus_1',
        providerSubscriptionId: 'sub_1',
        status: 'active',
      },
    ]);
    expect((await svc.getWebhookEvent(testDb, id))?.processedAt).toBeInstanceOf(Date);
  });

  test('concurrent processing of one event applies it once', async () => {
    const { id } = await store(checkout());
    let hooks = 0;
    const results = await Promise.all(
      Array.from({ length: 5 }, () =>
        svc.processWebhookEvent(testDb, id, async () => {
          hooks++;
        })
      )
    );
    expect(results.filter(r => r === 'processed')).toHaveLength(1);
    expect(hooks).toBe(1);
    expect(await rows()).toHaveLength(1);
  });

  test('updates, invoices and deletion apply to the subscription of their provider id', async () => {
    const setup = await store(checkout());
    await svc.processWebhookEvent(testDb, setup.id);

    const end = new Date('2031-01-01T00:00:00.000Z');
    const updated = await store({
      id: 'evt_2',
      createdAt: T(1),
      type: 'subscription.updated',
      providerSubscriptionId: 'sub_1',
      status: 'past_due',
      plan: 'team',
      currentPeriodEnd: end.toISOString(),
      cancelAtPeriodEnd: true,
    });
    const emitted: string[] = [];
    await svc.processWebhookEvent(testDb, updated.id, async (_tx, sub) => {
      emitted.push(`${sub.plan}/${sub.status}`);
    });
    expect(emitted).toEqual(['team/past_due']);
    expect((await rows())[0]).toMatchObject({ plan: 'team', cancelAtPeriodEnd: true });
    expect((await rows())[0]!.currentPeriodEnd?.getTime()).toBe(end.getTime());

    // A renewal that changes nothing the rest of the platform cares about emits nothing.
    const renewal = await store({
      id: 'evt_3',
      createdAt: T(2),
      type: 'subscription.updated',
      providerSubscriptionId: 'sub_1',
      status: 'past_due',
      plan: null,
      currentPeriodEnd: new Date('2031-02-01T00:00:00.000Z').toISOString(),
      cancelAtPeriodEnd: true,
    });
    await svc.processWebhookEvent(testDb, renewal.id, async () => {
      emitted.push('unexpected');
    });
    expect(emitted).toEqual(['team/past_due']);

    const invoice = (id: string, status: 'open' | 'paid'): BillingEvent => ({
      id,
      createdAt: T(3),
      type: 'invoice.recorded',
      providerSubscriptionId: 'sub_1',
      providerInvoiceId: 'in_1',
      amount: 5000,
      currency: 'usd',
      status,
      hostedUrl: 'https://pay.test/in_1',
      issuedAt: '2031-01-01T00:00:00.000Z',
    });
    for (const [id, status] of [
      ['evt_4', 'open'],
      ['evt_5', 'paid'],
    ] as const) {
      const stored = await store(invoice(id, status));
      await svc.processWebhookEvent(testDb, stored.id);
    }
    // The same invoice reported twice is one row, with the latest status.
    const list = await svc.listInvoices(testDb, user);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      status: 'paid',
      amount: 5000,
      hostedUrl: 'https://pay.test/in_1',
    });

    const deleted = await store({
      id: 'evt_6',
      createdAt: T(4),
      type: 'subscription.deleted',
      providerSubscriptionId: 'sub_1',
    });
    await svc.processWebhookEvent(testDb, deleted.id);
    expect((await rows())[0]).toMatchObject({ status: 'canceled', cancelAtPeriodEnd: false });
    expect(await svc.effectivePlan(testDb, user)).toBe(FREE_PLAN);
  });

  test('an event for a subscription not seen yet fails, stays unprocessed and can be retried', async () => {
    const early = await store({
      id: 'evt_early',
      createdAt: T(1),
      type: 'subscription.updated',
      providerSubscriptionId: 'sub_1',
      status: 'active',
      plan: 'pro',
      currentPeriodEnd: null,
      cancelAtPeriodEnd: false,
    });
    await expect(svc.processWebhookEvent(testDb, early.id)).rejects.toMatchObject({
      code: 'SUBSCRIPTION_NOT_FOUND',
    });
    expect((await svc.getWebhookEvent(testDb, early.id))?.processedAt).toBeNull();

    const first = await store(checkout());
    await svc.processWebhookEvent(testDb, first.id);
    expect(await svc.processWebhookEvent(testDb, early.id)).toBe('processed');
  });

  test('a throwing hook leaves the event unprocessed and the subscription unwritten', async () => {
    const { id } = await store(checkout());
    await expect(
      svc.processWebhookEvent(testDb, id, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await rows()).toHaveLength(0);
    expect((await svc.getWebhookEvent(testDb, id))?.processedAt).toBeNull();
    expect(await testDb.select().from(invoices)).toHaveLength(0);
  });

  describe('ordering', () => {
    const updated = (
      id: string,
      createdAt: string,
      extra: Partial<BillingEvent> = {}
    ): BillingEvent =>
      ({
        id,
        createdAt,
        type: 'subscription.updated',
        providerSubscriptionId: 'sub_1',
        status: 'active',
        plan: 'pro',
        currentPeriodEnd: null,
        cancelAtPeriodEnd: false,
        ...extra,
      }) as BillingEvent;

    const run = async (event: BillingEvent) => {
      const emitted: string[] = [];
      const { id } = await store(event);
      await svc.processWebhookEvent(testDb, id, async (_tx, sub) => {
        emitted.push(`${sub.plan}/${sub.status}`);
      });
      return { id, emitted };
    };

    test('a newer event then an older one leaves the newer state and emits once', async () => {
      await run(checkout('evt_c', T(0)));
      const newer = await run(updated('evt_new', T(20), { plan: 'team', status: 'past_due' }));
      expect(newer.emitted).toEqual(['team/past_due']);

      const older = await run(updated('evt_old', T(10), { plan: 'pro', status: 'active' }));
      expect(older.emitted).toEqual([]);
      expect((await svc.getWebhookEvent(testDb, older.id))?.processedAt).toBeInstanceOf(Date);
      expect((await rows())[0]).toMatchObject({ plan: 'team', status: 'past_due' });
      expect((await rows())[0]!.lastEventAt?.toISOString()).toBe(T(20));

      // An older cancellation does not end a subscription a newer event renewed.
      const staleDelete = await store({
        id: 'evt_old_del',
        createdAt: T(5),
        type: 'subscription.deleted',
        providerSubscriptionId: 'sub_1',
      });
      await svc.processWebhookEvent(testDb, staleDelete.id);
      expect((await rows())[0]!.status).toBe('past_due');
    });

    test('a stale checkout cannot replace a newer subscription state', async () => {
      await run(checkout('evt_c', T(10)));
      await run(updated('evt_new', T(30), { status: 'past_due' }));
      const stale = await run(checkout('evt_c_old', T(5)));
      expect(stale.emitted).toEqual([]);
      expect((await rows())[0]!.status).toBe('past_due');
    });

    test('a duplicate of the newest event is a no-op, and equal times apply in arrival order', async () => {
      await run(checkout('evt_c', T(0)));
      await run(updated('evt_a', T(20), { cancelAtPeriodEnd: true }));
      // Same content under another event id: nothing changes, so nothing is emitted.
      const same = await run(updated('evt_a2', T(20), { cancelAtPeriodEnd: true }));
      expect(same.emitted).toEqual([]);
      // Same time, different content: the one that arrives later wins.
      const later = await run(updated('evt_b', T(20), { cancelAtPeriodEnd: false }));
      expect(later.emitted).toEqual(['pro/active']);
      expect((await rows())[0]!.cancelAtPeriodEnd).toBe(false);
      // The identical delivery again is not stored a second time.
      expect((await store(updated('evt_b', T(20)))).stored).toBe(false);
    });
  });

  describe('invoice ordering', () => {
    const invoiceEvent = (
      id: string,
      status: 'open' | 'paid' | 'void',
      at: number
    ): BillingEvent => ({
      id,
      createdAt: T(at),
      type: 'invoice.recorded',
      providerSubscriptionId: 'sub_1',
      providerInvoiceId: 'in_1',
      amount: 5000,
      currency: 'usd',
      status,
      hostedUrl: null,
      issuedAt: T(0),
    });

    const apply = async (event: BillingEvent) => {
      const { id } = await store(event);
      await svc.processWebhookEvent(testDb, id);
      return (await svc.getWebhookEvent(testDb, id))!;
    };
    const only = async () => {
      const list = await svc.listInvoices(testDb, user);
      expect(list).toHaveLength(1);
      return list[0]!;
    };

    beforeEach(async () => {
      await apply(checkout('evt_c', T(0)));
    });

    test('paid, then an older failure, stays paid and the stale event is processed', async () => {
      await apply(invoiceEvent('evt_paid', 'paid', 20));
      const stale = await apply(invoiceEvent('evt_failed', 'open', 10));
      expect(stale.processedAt).toBeInstanceOf(Date);
      expect((await only()).status).toBe('paid');
    });

    test('failed, then paid, ends paid, and a later failure cannot reopen it', async () => {
      await apply(invoiceEvent('evt_failed', 'open', 10));
      expect((await only()).status).toBe('open');
      await apply(invoiceEvent('evt_paid', 'paid', 20));
      expect((await only()).status).toBe('paid');
      // Newer than the payment, but a paid invoice never goes back to open.
      await apply(invoiceEvent('evt_failed2', 'open', 30));
      const invoice = await only();
      expect(invoice.status).toBe('paid');
      expect(invoice.lastEventAt?.toISOString()).toBe(T(20));
    });

    test('a duplicate of the newest event changes nothing', async () => {
      await apply(invoiceEvent('evt_paid', 'paid', 20));
      const before = await only();
      await apply(invoiceEvent('evt_paid_again', 'paid', 20));
      expect((await store(invoiceEvent('evt_paid', 'paid', 20))).stored).toBe(false);
      expect(await only()).toEqual(before);
    });

    test('void is terminal', async () => {
      await apply(invoiceEvent('evt_void', 'void', 20));
      await apply(invoiceEvent('evt_open', 'open', 30));
      await apply(invoiceEvent('evt_paid', 'paid', 40));
      expect((await only()).status).toBe('void');
    });
  });
});
