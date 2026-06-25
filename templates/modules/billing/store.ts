// Persistence for the billing module. Self-contained SQLite (better-sqlite3) so the
// module works with zero infra — the table is created on first run. One row per
// user (user_id is UNIQUE) holding their current subscription state. For production,
// point BILLING_DB_FILE at a durable volume, or swap this file for your own DB layer
// (the rest of the module only depends on the `store` interface below).
import Database from 'better-sqlite3';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { billingConfig } from './config.js';

/** A subscription is exactly one of these statuses. 'none' = never subscribed. */
export type SubscriptionStatus = 'active' | 'canceled' | 'past_due' | 'none';

export interface SubscriptionRow {
  id: string;
  user_id: string;
  plan: string;
  status: SubscriptionStatus;
  current_period_end: number | null;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  created_at: number;
  updated_at: number;
}

/** An invoice line. Amounts are in cents; status mirrors Stripe's invoice states. */
export type InvoiceStatus = 'paid' | 'open' | 'void';

export interface InvoiceRow {
  id: string;
  user_id: string;
  amount: number; // cents
  currency: string;
  plan: string;
  status: InvoiceStatus;
  description: string | null;
  created_at: number;
}

const file = billingConfig.dbFile;
mkdirSync(dirname(file), { recursive: true });

const db = new Database(file);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE IF NOT EXISTS subscriptions (
    id TEXT PRIMARY KEY,
    user_id TEXT UNIQUE NOT NULL,
    plan TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'none',
    current_period_end INTEGER,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS subscriptions_stripe_sub_idx
    ON subscriptions(stripe_subscription_id);

  CREATE TABLE IF NOT EXISTS invoices (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    amount INTEGER NOT NULL,
    currency TEXT NOT NULL DEFAULT 'usd',
    plan TEXT NOT NULL,
    status TEXT NOT NULL,
    description TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS invoices_user_idx ON invoices(user_id);
`);

const now = () => Date.now();

export const store = {
  /** The user's current subscription, or undefined if they've never subscribed. */
  getByUser(userId: string): SubscriptionRow | undefined {
    return db.prepare('SELECT * FROM subscriptions WHERE user_id = ?').get(userId) as
      | SubscriptionRow
      | undefined;
  },

  /** Look up by Stripe subscription id (used when handling webhooks). */
  getByStripeSubscription(stripeSubscriptionId: string): SubscriptionRow | undefined {
    return db
      .prepare('SELECT * FROM subscriptions WHERE stripe_subscription_id = ?')
      .get(stripeSubscriptionId) as SubscriptionRow | undefined;
  },

  /**
   * Insert or update the user's subscription (keyed on user_id). Stripe ids are
   * preserved when not provided so a later update doesn't blow them away.
   */
  upsert(input: {
    userId: string;
    plan: string;
    status: SubscriptionStatus;
    currentPeriodEnd?: number | null;
    stripeCustomerId?: string | null;
    stripeSubscriptionId?: string | null;
  }): SubscriptionRow {
    const existing = this.getByUser(input.userId);
    const ts = now();
    if (existing) {
      db.prepare(
        `UPDATE subscriptions
           SET plan = ?, status = ?, current_period_end = ?,
               stripe_customer_id = COALESCE(?, stripe_customer_id),
               stripe_subscription_id = COALESCE(?, stripe_subscription_id),
               updated_at = ?
         WHERE user_id = ?`
      ).run(
        input.plan,
        input.status,
        input.currentPeriodEnd ?? null,
        input.stripeCustomerId ?? null,
        input.stripeSubscriptionId ?? null,
        ts,
        input.userId
      );
    } else {
      db.prepare(
        `INSERT INTO subscriptions
           (id, user_id, plan, status, current_period_end,
            stripe_customer_id, stripe_subscription_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        randomUUID(),
        input.userId,
        input.plan,
        input.status,
        input.currentPeriodEnd ?? null,
        input.stripeCustomerId ?? null,
        input.stripeSubscriptionId ?? null,
        ts,
        ts
      );
    }
    return this.getByUser(input.userId)!;
  },

  /** Flip just the status (e.g. cancel) without touching the plan. */
  setStatus(userId: string, status: SubscriptionStatus): SubscriptionRow | undefined {
    db.prepare('UPDATE subscriptions SET status = ?, updated_at = ? WHERE user_id = ?').run(
      status,
      now(),
      userId
    );
    return this.getByUser(userId);
  },

  /**
   * Record an invoice for a user. `currency` defaults to 'usd'. Returns the new row.
   * Called on subscribe/change-plan in mock mode; in stripe mode you'd populate this
   * from invoice.* webhooks instead.
   */
  createInvoice(input: {
    userId: string;
    amount: number; // cents
    plan: string;
    status: InvoiceStatus;
    description?: string | null;
    currency?: string;
  }): InvoiceRow {
    const id = randomUUID();
    db.prepare(
      `INSERT INTO invoices
         (id, user_id, amount, currency, plan, status, description, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      id,
      input.userId,
      input.amount,
      input.currency ?? 'usd',
      input.plan,
      input.status,
      input.description ?? null,
      now()
    );
    return db.prepare('SELECT * FROM invoices WHERE id = ?').get(id) as InvoiceRow;
  },

  /** A user's invoices, newest first (for a billing history page). */
  getInvoicesByUser(userId: string): InvoiceRow[] {
    return db
      .prepare('SELECT * FROM invoices WHERE user_id = ? ORDER BY created_at DESC')
      .all(userId) as InvoiceRow[];
  },
};
