import { newId } from '@morojs/stacks/kit';
import {
  and,
  desc,
  dbNow,
  eq,
  insertIfAbsent,
  isNotNull,
  lt,
  ne,
  retryTransaction,
  type Db,
  type DbOrTx,
  type Tx,
} from '@stack/db';
import { invoices, subscriptions, webhookEvents } from '@stack/db/schema/billing';
import { FREE_PLAN } from './plans.js';
import type {
  BillingEvent,
  InvoiceDraft,
  ProviderName,
  Subject,
  SubscriptionStatus,
} from './provider.js';

export type Subscription = typeof subscriptions.$inferSelect;
export type Invoice = typeof invoices.$inferSelect;
export type WebhookEvent = typeof webhookEvents.$inferSelect;

export type BillingErrorCode =
  | 'ALREADY_SUBSCRIBED'
  | 'NO_SUBSCRIPTION'
  | 'SAME_PLAN'
  | 'ALREADY_CANCELING'
  | 'NOT_CANCELING'
  | 'SUBSCRIPTION_NOT_FOUND';

export class BillingError extends Error {
  constructor(
    readonly code: BillingErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'BillingError';
  }
}

/**
 * Runs inside the write's own transaction, after the write and before commit, so an event or
 * job it enqueues exists exactly when the write does. If it throws, the write is rolled back.
 */
export type InTx<T> = (tx: Tx, result: T) => Promise<void>;

// ---- reading -------------------------------------------------------------------------------------

const subjectWhere = (subject: Subject) =>
  and(eq(subscriptions.subjectKind, subject.kind), eq(subscriptions.subjectId, subject.id));

export async function getSubscription(db: DbOrTx, subject: Subject): Promise<Subscription | null> {
  const rows = await db.select().from(subscriptions).where(subjectWhere(subject)).limit(1);
  return rows[0] ?? null;
}

/** A subscription that still grants its plan: not canceled or unpaid-for, and not run out. */
export function isLive(subscription: Subscription, now: Date = new Date()): boolean {
  if (!['active', 'trialing', 'past_due'].includes(subscription.status)) return false;
  const end = subscription.currentPeriodEnd;
  return !(subscription.cancelAtPeriodEnd && end && end.getTime() <= now.getTime());
}

/** The plan the subject gets today: its subscription's when that is live, otherwise free. */
export async function effectivePlan(db: DbOrTx, subject: Subject): Promise<string> {
  const subscription = await getSubscription(db, subject);
  return subscription && isLive(subscription) ? subscription.plan : FREE_PLAN;
}

export function listInvoices(db: DbOrTx, subject: Subject): Promise<Invoice[]> {
  return db
    .select()
    .from(invoices)
    .where(and(eq(invoices.subjectKind, subject.kind), eq(invoices.subjectId, subject.id)))
    .orderBy(desc(invoices.issuedAt), desc(invoices.createdAt), desc(invoices.id));
}

// ---- writing -------------------------------------------------------------------------------------

/** Thrown inside a transaction when another caller created the row first; the write is retried. */
class LostRace extends Error {}

/**
 * A transaction that is run again when the database breaks a deadlock, and when another caller
 * inserted the same subscription first (then the row exists and the retry updates it). Ending the
 * transaction on a lost insert matters on MySQL, where a duplicate-key insert keeps a lock until
 * the transaction ends.
 */
async function write<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await retryTransaction(db, fn);
    } catch (error) {
      if (!(error instanceof LostRace)) throw error;
    }
  }
  throw new Error('billing: could not settle a concurrent write to one subscription');
}

type Where = ReturnType<typeof subjectWhere>;

/**
 * Locks the matching subscription for the rest of the transaction. A plain read comes first so
 * that an absent row is not gap-locked on MySQL, where two creators would deadlock each other.
 */
async function lockSubscription(tx: Tx, where: Where): Promise<Subscription | null> {
  const probe = await tx.select({ id: subscriptions.id }).from(subscriptions).where(where).limit(1);
  const id = probe[0]?.id;
  if (id === undefined) return null;
  const rows = await tx.select().from(subscriptions).where(eq(subscriptions.id, id)).for('update');
  return rows[0] ?? null;
}

async function reread(tx: Tx, id: string): Promise<Subscription> {
  const rows = await tx.select().from(subscriptions).where(eq(subscriptions.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error('billing: subscription disappeared inside its own transaction');
  return row;
}

async function recordInvoice(tx: Tx, subject: Subject, draft: InvoiceDraft): Promise<void> {
  await tx.insert(invoices).values({
    id: newId(),
    subjectKind: subject.kind,
    subjectId: subject.id,
    amount: draft.amount,
    currency: draft.currency,
    status: draft.status,
    providerInvoiceId: draft.providerInvoiceId,
    hostedUrl: draft.hostedUrl,
    issuedAt: draft.issuedAt,
  });
}

export interface ActivateInput {
  plan: string;
  provider: ProviderName;
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
  currentPeriodEnd: Date | null;
  invoice: InvoiceDraft | null;
}

/**
 * Starts a subscription that is already paid (mock mode). A subject that still has a live
 * subscription cannot subscribe again; one whose subscription ended is given a new one in the
 * same row. Two concurrent calls for one subject leave one subscription and one winner.
 */
export function activateSubscription(
  db: Db,
  subject: Subject,
  input: ActivateInput,
  inTx?: InTx<Subscription>
): Promise<Subscription> {
  return write(db, async tx => {
    const existing = await lockSubscription(tx, subjectWhere(subject));
    if (existing && isLive(existing)) {
      throw new BillingError('ALREADY_SUBSCRIBED', 'Already subscribed; change the plan instead.');
    }
    const values = {
      plan: input.plan,
      status: 'active' as const,
      provider: input.provider,
      providerCustomerId: input.providerCustomerId,
      providerSubscriptionId: input.providerSubscriptionId,
      currentPeriodEnd: input.currentPeriodEnd,
      cancelAtPeriodEnd: false,
      // A new subscription starts its own event history.
      lastEventAt: null,
    };
    let row: Subscription;
    if (existing) {
      await tx.update(subscriptions).set(values).where(eq(subscriptions.id, existing.id));
      row = await reread(tx, existing.id);
    } else {
      const id = newId();
      const inserted = await insertIfAbsent(tx, subscriptions, {
        id,
        subjectKind: subject.kind,
        subjectId: subject.id,
        ...values,
      });
      if (!inserted) throw new LostRace();
      row = await reread(tx, id);
    }
    if (input.invoice) await recordInvoice(tx, subject, input.invoice);
    await inTx?.(tx, row);
    return row;
  });
}

/** Moves a live subscription to another plan. */
export function changePlan(
  db: Db,
  subject: Subject,
  input: { plan: string; invoice: InvoiceDraft | null },
  inTx?: InTx<Subscription>
): Promise<Subscription> {
  return write(db, async tx => {
    const existing = await lockSubscription(tx, subjectWhere(subject));
    if (!existing || !isLive(existing)) {
      throw new BillingError('NO_SUBSCRIPTION', 'There is no active subscription to change.');
    }
    if (existing.plan === input.plan) {
      throw new BillingError('SAME_PLAN', 'The subscription is already on this plan.');
    }
    await tx
      .update(subscriptions)
      .set({ plan: input.plan })
      .where(eq(subscriptions.id, existing.id));
    if (input.invoice) await recordInvoice(tx, subject, input.invoice);
    const row = await reread(tx, existing.id);
    await inTx?.(tx, row);
    return row;
  });
}

/** Ends the plan at the end of the paid period (`true`), or keeps it going (`false`). */
export function setCancelAtPeriodEnd(
  db: Db,
  subject: Subject,
  cancel: boolean,
  inTx?: InTx<Subscription>
): Promise<Subscription> {
  return write(db, async tx => {
    const existing = await lockSubscription(tx, subjectWhere(subject));
    if (!existing || !isLive(existing)) {
      throw new BillingError('NO_SUBSCRIPTION', 'There is no active subscription.');
    }
    if (existing.cancelAtPeriodEnd === cancel) {
      throw cancel
        ? new BillingError('ALREADY_CANCELING', 'The subscription already ends at the period end.')
        : new BillingError('NOT_CANCELING', 'The subscription is not set to end.');
    }
    await tx
      .update(subscriptions)
      .set({ cancelAtPeriodEnd: cancel })
      .where(eq(subscriptions.id, existing.id));
    const row = await reread(tx, existing.id);
    await inTx?.(tx, row);
    return row;
  });
}

// What makes a subscription due to end, judged on the database clock so pods that disagree about
// the time agree here.
const dueToExpire = and(
  eq(subscriptions.cancelAtPeriodEnd, true),
  ne(subscriptions.status, 'canceled'),
  isNotNull(subscriptions.currentPeriodEnd),
  lt(subscriptions.currentPeriodEnd, dbNow)
);

/**
 * Cancels every subscription that was set to end and whose period has run out. Each one is its
 * own transaction, so a failure leaves the others done and is retried by the next run. Returns
 * how many it ended.
 */
export async function expireSubscriptions(
  db: Db,
  inTx?: InTx<Subscription>,
  batch = 200
): Promise<number> {
  const due = await db
    .select({ id: subscriptions.id })
    .from(subscriptions)
    .where(dueToExpire)
    .limit(batch);
  let ended = 0;
  for (const { id } of due) {
    const done = await write(db, async tx => {
      // Re-checked under the lock: a resume or a webhook may have got there first.
      const rows = await tx
        .select()
        .from(subscriptions)
        .where(and(eq(subscriptions.id, id), dueToExpire))
        .for('update');
      if (!rows[0]) return false;
      await tx
        .update(subscriptions)
        .set({ status: 'canceled', cancelAtPeriodEnd: false })
        .where(eq(subscriptions.id, id));
      await inTx?.(tx, await reread(tx, id));
      return true;
    });
    if (done) ended++;
  }
  return ended;
}

// ---- webhooks ------------------------------------------------------------------------------------

/**
 * Stores a verified event once. `inTx` runs only for the delivery that stored it, in the same
 * transaction, so the processing job exists exactly when the event does. A repeat delivery
 * returns `stored: false` and does nothing.
 */
export function storeWebhookEvent(
  db: Db,
  event: BillingEvent,
  inTx?: InTx<WebhookEvent>
): Promise<{ stored: boolean }> {
  return retryTransaction(db, async tx => {
    const id = newId();
    const stored = await insertIfAbsent(tx, webhookEvents, {
      id,
      providerEventId: event.id,
      type: event.type,
      payload: event,
    });
    if (!stored) return { stored: false };
    const rows = await tx.select().from(webhookEvents).where(eq(webhookEvents.id, id)).limit(1);
    await inTx?.(tx, rows[0]!);
    return { stored: true };
  });
}

export async function getWebhookEvent(db: DbOrTx, id: string): Promise<WebhookEvent | null> {
  const rows = await db.select().from(webhookEvents).where(eq(webhookEvents.id, id)).limit(1);
  return rows[0] ?? null;
}

const differs = (before: Subscription | null, after: Subscription): boolean =>
  !before ||
  before.plan !== after.plan ||
  before.status !== after.status ||
  before.cancelAtPeriodEnd !== after.cancelAtPeriodEnd;

const providerWhere = (providerSubscriptionId: string) =>
  eq(subscriptions.providerSubscriptionId, providerSubscriptionId);

async function subscriptionOfProvider(
  tx: Tx,
  providerSubscriptionId: string
): Promise<Subscription> {
  const row = await lockSubscription(tx, providerWhere(providerSubscriptionId));
  // Stripe does not order its events, so this may simply have arrived early; the job is retried.
  if (!row) {
    throw new BillingError(
      'SUBSCRIPTION_NOT_FOUND',
      `No subscription for provider subscription ${providerSubscriptionId} yet.`
    );
  }
  return row;
}

/**
 * True when the row already reflects an event created after this one. Equal times are not stale:
 * they apply in arrival order.
 */
const isStale = (row: Subscription | null, at: Date): boolean =>
  !!row?.lastEventAt && at.getTime() < row.lastEventAt.getTime();

/**
 * Applies one event to the subscription and invoices. Returns the subscription when it changed;
 * a stale event changes nothing. Events can arrive in any order, so each one is judged against
 * the creation time of the newest event already applied to the row it would change.
 */
async function applyEvent(tx: Tx, event: BillingEvent): Promise<Subscription | null> {
  const parsed = new Date(event.createdAt);
  const at = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  switch (event.type) {
    case 'checkout.completed': {
      const subject: Subject = { kind: event.subjectKind, id: event.subjectId };
      const existing = await lockSubscription(tx, subjectWhere(subject));
      if (isStale(existing, at)) return null;
      const values = {
        lastEventAt: at,
        plan: event.plan,
        status: 'active' as const,
        provider: 'stripe' as const,
        providerCustomerId: event.providerCustomerId,
        providerSubscriptionId: event.providerSubscriptionId,
        // The period arrives with the subscription's own events.
        currentPeriodEnd:
          existing && existing.providerSubscriptionId === event.providerSubscriptionId
            ? existing.currentPeriodEnd
            : null,
        cancelAtPeriodEnd: false,
      };
      let row: Subscription;
      if (existing) {
        await tx.update(subscriptions).set(values).where(eq(subscriptions.id, existing.id));
        row = await reread(tx, existing.id);
      } else {
        const id = newId();
        const inserted = await insertIfAbsent(tx, subscriptions, {
          id,
          subjectKind: subject.kind,
          subjectId: subject.id,
          ...values,
        });
        if (!inserted) throw new LostRace();
        row = await reread(tx, id);
      }
      return differs(existing, row) ? row : null;
    }
    case 'subscription.updated': {
      const existing = await subscriptionOfProvider(tx, event.providerSubscriptionId);
      if (isStale(existing, at)) return null;
      await tx
        .update(subscriptions)
        .set({
          lastEventAt: at,
          status: event.status as SubscriptionStatus,
          plan: event.plan ?? existing.plan,
          currentPeriodEnd: event.currentPeriodEnd
            ? new Date(event.currentPeriodEnd)
            : existing.currentPeriodEnd,
          cancelAtPeriodEnd: event.cancelAtPeriodEnd,
        })
        .where(eq(subscriptions.id, existing.id));
      const row = await reread(tx, existing.id);
      return differs(existing, row) ? row : null;
    }
    case 'subscription.deleted': {
      const existing = await subscriptionOfProvider(tx, event.providerSubscriptionId);
      if (isStale(existing, at)) return null;
      await tx
        .update(subscriptions)
        .set({ lastEventAt: at, status: 'canceled', cancelAtPeriodEnd: false })
        .where(eq(subscriptions.id, existing.id));
      const row = await reread(tx, existing.id);
      return differs(existing, row) ? row : null;
    }
    case 'invoice.recorded': {
      const subscription = await subscriptionOfProvider(tx, event.providerSubscriptionId);
      // The same invoice is reported as it changes (open, then paid), and the reports can arrive
      // in any order. An older one is ignored, and so is a move that can never be right: a paid
      // invoice does not become open again, and a void one is final.
      const probe = await tx
        .select({ id: invoices.id })
        .from(invoices)
        .where(eq(invoices.providerInvoiceId, event.providerInvoiceId))
        .limit(1);
      const existingId = probe[0]?.id;
      if (existingId === undefined) {
        const inserted = await insertIfAbsent(tx, invoices, {
          id: newId(),
          subjectKind: subscription.subjectKind,
          subjectId: subscription.subjectId,
          amount: event.amount,
          currency: event.currency,
          status: event.status,
          providerInvoiceId: event.providerInvoiceId,
          hostedUrl: event.hostedUrl,
          issuedAt: new Date(event.issuedAt),
          lastEventAt: at,
        });
        if (!inserted) throw new LostRace();
        return null;
      }
      const locked = await tx
        .select()
        .from(invoices)
        .where(eq(invoices.id, existingId))
        .for('update');
      const current = locked[0];
      if (!current) return null;
      const older = !!current.lastEventAt && at.getTime() < current.lastEventAt.getTime();
      const impossible =
        current.status === 'void' || (current.status === 'paid' && event.status === 'open');
      if (older || impossible) return null;
      await tx
        .update(invoices)
        .set({
          status: event.status,
          amount: event.amount,
          hostedUrl: event.hostedUrl,
          lastEventAt: at,
        })
        .where(eq(invoices.id, existingId));
      return null;
    }
  }
}

/**
 * Applies a stored event and marks it processed, in one transaction. Safe to run twice and to
 * run concurrently: the event row is locked and an already processed one is skipped. `inTx`
 * runs with the subscription when the event changed it.
 */
export function processWebhookEvent(
  db: Db,
  eventId: string,
  inTx?: InTx<Subscription>
): Promise<'processed' | 'skipped'> {
  return write(db, async tx => {
    const rows = await tx
      .select()
      .from(webhookEvents)
      .where(eq(webhookEvents.id, eventId))
      .for('update');
    const stored = rows[0];
    if (!stored || stored.processedAt) return 'skipped';
    const changed = await applyEvent(tx, stored.payload as BillingEvent);
    await tx
      .update(webhookEvents)
      .set({ processedAt: new Date() })
      .where(eq(webhookEvents.id, eventId));
    if (changed) await inTx?.(tx, changed);
    return 'processed';
  });
}
