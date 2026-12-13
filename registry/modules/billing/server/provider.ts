// The payment provider behind billing. `mock` needs nothing and activates plans at once, so a
// project works before any account exists; `stripe` sells through Stripe Checkout and learns the
// outcome from signed webhooks. A provider only talks to its service: it never touches the
// database, so every state change stays in one transaction in the service.
import { badRequest } from '@morojs/stacks/kit';
import type { Plan } from './plans.js';

export type SubjectKind = 'org' | 'user';
export type SubscriptionStatus = 'active' | 'trialing' | 'past_due' | 'canceled' | 'incomplete';
export type InvoiceStatus = 'paid' | 'open' | 'void';
export type ProviderName = 'mock' | 'stripe';

export interface Subject {
  kind: SubjectKind;
  id: string;
}

/** An invoice the provider issued synchronously (mock mode); Stripe's arrive by webhook. */
export interface InvoiceDraft {
  amount: number;
  currency: string;
  status: InvoiceStatus;
  providerInvoiceId: string | null;
  hostedUrl: string | null;
  issuedAt: Date;
}

/** What a provider needs to know about the subscription it is changing. */
export interface ProviderSubscription {
  providerCustomerId: string | null;
  providerSubscriptionId: string | null;
}

export interface CheckoutRequest {
  subject: Subject;
  plan: Plan;
  email: string | null;
  providerCustomerId: string | null;
  successUrl: string;
  cancelUrl: string;
}

export type CheckoutOutcome =
  | {
      type: 'activated';
      providerCustomerId: string | null;
      providerSubscriptionId: string | null;
      currentPeriodEnd: Date;
      invoice: InvoiceDraft | null;
    }
  | { type: 'redirect'; url: string };

export interface PlanChangeOutcome {
  invoice: InvoiceDraft | null;
}

/**
 * A webhook delivery reduced to what billing understands, with plain JSON values so it can be
 * stored and processed later by the worker. Times are ISO strings.
 */
export type BillingEvent = { createdAt: string } & (
  | {
      id: string;
      type: 'checkout.completed';
      subjectKind: SubjectKind;
      subjectId: string;
      plan: string;
      providerCustomerId: string | null;
      providerSubscriptionId: string | null;
    }
  | {
      id: string;
      type: 'subscription.updated';
      providerSubscriptionId: string;
      status: SubscriptionStatus;
      /** Null when the provider did not say which plan; the stored plan is kept. */
      plan: string | null;
      currentPeriodEnd: string | null;
      cancelAtPeriodEnd: boolean;
    }
  | { id: string; type: 'subscription.deleted'; providerSubscriptionId: string }
  | {
      id: string;
      type: 'invoice.recorded';
      providerSubscriptionId: string;
      providerInvoiceId: string;
      amount: number;
      currency: string;
      status: InvoiceStatus;
      hostedUrl: string | null;
      issuedAt: string;
    }
);

export interface BillingProvider {
  readonly name: ProviderName;
  /** The request header carrying the webhook signature. */
  readonly signatureHeader: string;
  /** Whether the provider has a hosted page where customers manage their own billing. */
  readonly hasPortal: boolean;
  createCheckout(request: CheckoutRequest): Promise<CheckoutOutcome>;
  changePlan(subscription: ProviderSubscription, plan: Plan): Promise<PlanChangeOutcome>;
  /** Keeps the plan until the end of the paid period. */
  cancel(subscription: ProviderSubscription): Promise<void>;
  resume(subscription: ProviderSubscription): Promise<void>;
  createPortalSession(input: { providerCustomerId: string; returnUrl: string }): Promise<string>;
  /**
   * Checks the signature over the exact bytes received and returns the event, or `null` for a
   * genuine event billing has no use for. Throws a 400 when the signature does not verify.
   */
  verifyWebhook(rawBody: Buffer, signature: string | undefined): BillingEvent | null;
}

const THIRTY_DAYS_MS = 30 * 24 * 3_600_000;

// ---- mock ---------------------------------------------------------------------------------------

export function createMockProvider(): BillingProvider {
  const invoiceFor = (plan: Plan): InvoiceDraft | null =>
    plan.priceCents > 0
      ? {
          amount: plan.priceCents,
          currency: plan.currency,
          status: 'paid',
          providerInvoiceId: null,
          hostedUrl: null,
          issuedAt: new Date(),
        }
      : null;

  return {
    name: 'mock',
    signatureHeader: 'x-billing-signature',
    hasPortal: false,
    async createCheckout({ plan }) {
      return {
        type: 'activated',
        providerCustomerId: null,
        providerSubscriptionId: null,
        currentPeriodEnd: new Date(Date.now() + THIRTY_DAYS_MS),
        invoice: invoiceFor(plan),
      };
    },
    async changePlan(_subscription, plan) {
      return { invoice: invoiceFor(plan) };
    },
    async cancel() {},
    async resume() {},
    async createPortalSession() {
      throw badRequest('The customer portal needs a payment provider; billing is in mock mode', {
        code: 'not_available',
      });
    },
    verifyWebhook() {
      throw badRequest('Webhooks are not accepted in mock mode', { code: 'not_available' });
    },
  };
}

// ---- stripe -------------------------------------------------------------------------------------

type Json = Record<string, any>;

/**
 * The few methods of the Stripe client billing calls. Typed here instead of imported so the
 * `stripe` package is only needed at runtime, and so tests can pass a fake.
 */
export interface StripeClient {
  checkout: { sessions: { create(params: Json): Promise<{ url?: string | null }> } };
  billingPortal: { sessions: { create(params: Json): Promise<{ url: string }> } };
  subscriptions: {
    retrieve(id: string): Promise<Json>;
    update(id: string, params: Json): Promise<unknown>;
  };
  webhooks: { constructEvent(payload: Buffer | string, signature: string, secret: string): Json };
}

export type StripeClientFactory = (secretKey: string) => StripeClient | Promise<StripeClient>;

/** Loads the `stripe` package only when it is asked for, so mock mode never needs it. */
export const loadStripeClient: StripeClientFactory = async secretKey => {
  // A variable specifier keeps the compiler and bundlers from resolving the optional package.
  const specifier = 'stripe';
  let mod: Json;
  try {
    mod = await import(specifier);
  } catch {
    throw new Error(
      'billing: BILLING_PROVIDER=stripe needs the "stripe" package; run `npm install stripe`'
    );
  }
  const Stripe = mod.default ?? mod;
  return new Stripe(secretKey) as StripeClient;
};

type DistributiveOmit<T, K extends keyof any> = T extends unknown ? Omit<T, K> : never;

export interface StripeProviderOptions {
  client: StripeClient;
  webhookSecret: string;
  /** Plan id to Stripe price id. */
  prices: Readonly<Record<string, string>>;
}

const SUBJECT_KINDS: readonly string[] = ['org', 'user'];

const STATUS: Record<string, SubscriptionStatus> = {
  active: 'active',
  trialing: 'trialing',
  past_due: 'past_due',
  unpaid: 'past_due',
  paused: 'past_due',
  canceled: 'canceled',
  incomplete_expired: 'canceled',
  incomplete: 'incomplete',
};

const idOf = (value: unknown): string | null => {
  if (typeof value === 'string' && value !== '') return value;
  const id = (value as { id?: unknown } | null)?.id;
  return typeof id === 'string' && id !== '' ? id : null;
};

const isoFromSeconds = (value: unknown): string | null =>
  typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : null;

export function createStripeProvider(options: StripeProviderOptions): BillingProvider {
  const { client, webhookSecret, prices } = options;
  const planByPrice = new Map(Object.entries(prices).map(([plan, price]) => [price, plan]));

  const priceFor = (plan: Plan): string => {
    const price = prices[plan.id];
    // A configuration mistake, not the caller's: it is logged by the kit and shown as a 500.
    if (!price) throw new Error(`billing: no Stripe price is configured for plan "${plan.id}"`);
    return price;
  };

  const needSubscription = (subscription: ProviderSubscription): string => {
    if (!subscription.providerSubscriptionId) {
      throw badRequest('This subscription is not managed by Stripe', { code: 'not_available' });
    }
    return subscription.providerSubscriptionId;
  };

  function normalize(event: Json): BillingEvent | null {
    const object: Json = event.data?.object ?? {};
    // When Stripe created the event, not when it reached us: deliveries are concurrent and
    // retried for days, so arrival order says nothing about which state is newer.
    const createdAt = isoFromSeconds(event.created) ?? new Date().toISOString();
    const normalized = normalizeObject(String(event.id), event.type, object);
    return normalized ? { ...normalized, createdAt } : null;
  }

  function normalizeObject(
    id: string,
    type: string,
    object: Json
  ): DistributiveOmit<BillingEvent, 'createdAt'> | null {
    const event = { type };
    switch (event.type) {
      case 'checkout.session.completed': {
        const meta: Json = object.metadata ?? {};
        if (object.mode !== 'subscription') return null;
        if (!SUBJECT_KINDS.includes(meta.subjectKind) || !meta.subjectId || !meta.plan) return null;
        return {
          id,
          type: 'checkout.completed',
          subjectKind: meta.subjectKind,
          subjectId: String(meta.subjectId),
          plan: String(meta.plan),
          providerCustomerId: idOf(object.customer),
          providerSubscriptionId: idOf(object.subscription),
        };
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated': {
        const providerSubscriptionId = idOf(object.id);
        if (!providerSubscriptionId) return null;
        const item: Json | undefined = object.items?.data?.[0];
        const planFromPrice = item?.price?.id ? planByPrice.get(item.price.id) : undefined;
        return {
          id,
          type: 'subscription.updated',
          providerSubscriptionId,
          status: STATUS[String(object.status)] ?? 'incomplete',
          plan: object.metadata?.plan ?? planFromPrice ?? null,
          // Newer API versions report the period on the item, older ones on the subscription.
          currentPeriodEnd: isoFromSeconds(object.current_period_end ?? item?.current_period_end),
          cancelAtPeriodEnd: object.cancel_at_period_end === true,
        };
      }
      case 'customer.subscription.deleted': {
        const providerSubscriptionId = idOf(object.id);
        return providerSubscriptionId
          ? { id, type: 'subscription.deleted', providerSubscriptionId }
          : null;
      }
      case 'invoice.paid':
      case 'invoice.payment_succeeded':
      case 'invoice.payment_failed':
      case 'invoice.voided': {
        const providerSubscriptionId = idOf(
          object.subscription ?? object.parent?.subscription_details?.subscription
        );
        const providerInvoiceId = idOf(object.id);
        if (!providerSubscriptionId || !providerInvoiceId) return null;
        const status: InvoiceStatus =
          event.type === 'invoice.voided'
            ? 'void'
            : event.type === 'invoice.payment_failed'
              ? 'open'
              : 'paid';
        return {
          id,
          type: 'invoice.recorded',
          providerSubscriptionId,
          providerInvoiceId,
          amount: Number(status === 'paid' ? object.amount_paid : object.amount_due) || 0,
          currency: String(object.currency ?? 'usd').toLowerCase(),
          status,
          hostedUrl:
            typeof object.hosted_invoice_url === 'string' ? object.hosted_invoice_url : null,
          issuedAt: isoFromSeconds(object.created) ?? new Date().toISOString(),
        };
      }
      default:
        return null;
    }
  }

  return {
    name: 'stripe',
    signatureHeader: 'stripe-signature',
    hasPortal: true,

    async createCheckout(request) {
      const metadata = {
        subjectKind: request.subject.kind,
        subjectId: request.subject.id,
        plan: request.plan.id,
      };
      const session = await client.checkout.sessions.create({
        mode: 'subscription',
        line_items: [{ price: priceFor(request.plan), quantity: 1 }],
        ...(request.providerCustomerId
          ? { customer: request.providerCustomerId }
          : request.email
            ? { customer_email: request.email }
            : {}),
        client_reference_id: request.subject.id,
        metadata,
        subscription_data: { metadata },
        success_url: request.successUrl,
        cancel_url: request.cancelUrl,
      });
      if (!session.url)
        throw new Error('billing: Stripe returned a checkout session without a URL');
      return { type: 'redirect', url: session.url };
    },

    async changePlan(subscription, plan) {
      const id = needSubscription(subscription);
      const current = await client.subscriptions.retrieve(id);
      const item = current.items?.data?.[0];
      if (!item?.id) throw new Error(`billing: Stripe subscription ${id} has no items`);
      await client.subscriptions.update(id, {
        items: [{ id: item.id, price: priceFor(plan) }],
        proration_behavior: 'create_prorations',
        metadata: { plan: plan.id },
      });
      // The prorated invoice reaches us by webhook.
      return { invoice: null };
    },

    async cancel(subscription) {
      await client.subscriptions.update(needSubscription(subscription), {
        cancel_at_period_end: true,
      });
    },

    async resume(subscription) {
      await client.subscriptions.update(needSubscription(subscription), {
        cancel_at_period_end: false,
      });
    },

    async createPortalSession({ providerCustomerId, returnUrl }) {
      const session = await client.billingPortal.sessions.create({
        customer: providerCustomerId,
        return_url: returnUrl,
      });
      return session.url;
    },

    verifyWebhook(rawBody, signature) {
      if (!signature) throw badRequest('Missing webhook signature', { code: 'invalid_signature' });
      let event: Json;
      try {
        event = client.webhooks.constructEvent(rawBody, signature, webhookSecret);
      } catch {
        // The library's message can echo what it was given; the caller gets a fixed one.
        throw badRequest('Invalid webhook signature', { code: 'invalid_signature' });
      }
      return normalize(event);
    },
  };
}
