import {
  badRequest,
  conflict,
  defineModule,
  forbidden,
  type EntitlementsCapability,
  type RouteHandlers,
  type StackRequest,
} from '@morojs/stacks/kit';
import type { Tx } from '@stack/db';
import manifest from '../module.json' with { type: 'json' };
import { contract } from '../contract/index.js';
import { FREE_PLAN, createCatalog, optionsSchema, type Plan } from './plans.js';
import {
  createMockProvider,
  createStripeProvider,
  loadStripeClient,
  type BillingProvider,
  type StripeClientFactory,
  type Subject,
} from './provider.js';
import * as svc from './service.js';

type Handlers = RouteHandlers<typeof contract>;

const PROCESS_WEBHOOK = 'billing.process-webhook';
// An event can arrive before the event that creates its subscription, so it is retried with the
// queue's backoff (about five minutes in all) and then left as a failed job.
const WEBHOOK_MAX_ATTEMPTS = 6;

export interface BillingModuleOptions {
  /** How the Stripe client is made; tests pass a fake so nothing reaches the network. */
  stripeClient?: StripeClientFactory;
}

const iso = (d: Date): string => d.toISOString();

const toSubscription = (s: svc.Subscription) => ({
  id: s.id,
  subjectKind: s.subjectKind,
  subjectId: s.subjectId,
  plan: s.plan,
  status: s.status,
  provider: s.provider,
  currentPeriodEnd: s.currentPeriodEnd ? iso(s.currentPeriodEnd) : null,
  cancelAtPeriodEnd: s.cancelAtPeriodEnd,
  createdAt: iso(s.createdAt),
  updatedAt: iso(s.updatedAt),
});

const toInvoice = (i: svc.Invoice) => ({
  id: i.id,
  amount: i.amount,
  currency: i.currency,
  status: i.status,
  hostedUrl: i.hostedUrl,
  issuedAt: iso(i.issuedAt),
});

const toPlan = (p: Plan) => ({
  id: p.id,
  nameKey: p.nameKey,
  priceCents: p.priceCents,
  currency: p.currency,
  features: [...p.features],
  limits: { ...p.limits },
});

/** The one place the service's typed errors become the kit's HTTP errors. */
function toHttpError(error: unknown): unknown {
  if (!(error instanceof svc.BillingError)) return error;
  switch (error.code) {
    case 'ALREADY_SUBSCRIBED':
      return conflict(error.message, { code: 'already_subscribed' });
    case 'ALREADY_CANCELING':
      return conflict(error.message, { code: 'already_canceling' });
    case 'NOT_CANCELING':
      return conflict(error.message, { code: 'not_canceling' });
    case 'NO_SUBSCRIPTION':
      return badRequest(error.message, { code: 'not_subscribed' });
    case 'SAME_PLAN':
      return badRequest(error.message, { code: 'same_plan' });
    case 'SUBSCRIPTION_NOT_FOUND':
      return error;
  }
}

function withHttpErrors(handlers: Handlers): Handlers {
  const wrapped: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [name, handler] of Object.entries(handlers)) {
    wrapped[name] = async input => {
      try {
        return await (handler as (input: unknown) => unknown)(input);
      } catch (error) {
        throw toHttpError(error);
      }
    };
  }
  return wrapped as unknown as Handlers;
}

const headerValue = (req: StackRequest, name: string): string | undefined => {
  const raw = req.headers?.[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value !== '' ? value : undefined;
};

export function createBillingModule(options: BillingModuleOptions = {}) {
  return defineModule({
    manifest,
    options: optionsSchema,
    async setup(ctx) {
      // The plans come from `modules.billing.plans` in stack.config.ts; the defaults are plans.ts.
      const catalog = createCatalog(ctx.options.plans);
      const identity = ctx.use('identity');
      const events = ctx.use('events');
      const queue = ctx.use('queue');
      const tenant = ctx.maybe('tenant');
      const db = ctx.db;
      const appUrl = (ctx.env.APP_URL ?? '').replace(/\/+$/, '');

      const provider = await createProvider();

      async function createProvider(): Promise<BillingProvider> {
        const mode = ctx.env.BILLING_PROVIDER || 'mock';
        if (mode === 'mock') return createMockProvider();
        if (mode !== 'stripe') {
          throw new Error(`billing: BILLING_PROVIDER must be "mock" or "stripe", got "${mode}"`);
        }
        const secretKey = ctx.env.STRIPE_SECRET_KEY;
        if (!secretKey) {
          throw new Error('billing: BILLING_PROVIDER=stripe needs STRIPE_SECRET_KEY to be set');
        }
        const webhookSecret = ctx.env.STRIPE_WEBHOOK_SECRET;
        if (!webhookSecret) {
          throw new Error('billing: BILLING_PROVIDER=stripe needs STRIPE_WEBHOOK_SECRET to be set');
        }
        const prices: Record<string, string> = {};
        for (const plan of catalog.plans) {
          if (plan.priceCents === 0) continue;
          const price =
            plan.stripePriceId ?? ctx.env[`BILLING_STRIPE_PRICE_${plan.id.toUpperCase()}`];
          if (price) prices[plan.id] = price;
          else
            ctx.log.warn(
              `No Stripe price for plan "${plan.id}"; it cannot be sold until one is set (stripePriceId in stack.config.ts${['pro', 'team'].includes(plan.id) ? ` or BILLING_STRIPE_PRICE_${plan.id.toUpperCase()}` : ''})`
            );
        }
        const client = await (options.stripeClient ?? loadStripeClient)(secretKey);
        return createStripeProvider({ client, webhookSecret, prices });
      }

      // ---- who is billed -------------------------------------------------------------------
      // The organization the request is for when tenancy is installed, otherwise the signed-in
      // user. It is never read from the body or query: the permission was granted in this one.

      const subjectOf = (req: StackRequest): Subject =>
        tenant
          ? { kind: 'org', id: tenant.require(req).orgId }
          : { kind: 'user', id: identity.require(req).user.id };

      const subjectOrNull = (req: StackRequest): Subject | null => {
        if (tenant) {
          const current = tenant.get(req);
          return current ? { kind: 'org', id: current.orgId } : null;
        }
        const { user } = identity.get(req);
        return user ? { kind: 'user', id: user.id } : null;
      };

      // ---- entitlements --------------------------------------------------------------------
      // Nothing is cached: a plan change is visible to the very next request, on every replica.

      const planOf = async (req: StackRequest): Promise<string> => {
        const subject = subjectOrNull(req);
        if (!subject) return FREE_PLAN;
        const id = await svc.effectivePlan(db, subject);
        // A plan removed from the catalog grants nothing rather than everything.
        return catalog.getPlan(id) ? id : FREE_PLAN;
      };

      const entitlements: EntitlementsCapability = {
        plan: planOf,
        async has(req, feature) {
          return catalog.hasFeature(await planOf(req), feature);
        },
        async require(req, feature) {
          if (!catalog.hasFeature(await planOf(req), feature)) {
            throw forbidden(`Your plan does not include "${feature}"`, { code: 'plan_required' });
          }
        },
        async limit(req, name) {
          return catalog.limit(await planOf(req), name);
        },
      };
      ctx.provide('entitlements', entitlements);

      // ---- routes --------------------------------------------------------------------------

      const emitChanged = (tx: Tx, s: svc.Subscription) =>
        events.emit(tx, 'billing.subscription.changed', {
          subjectKind: s.subjectKind,
          subjectId: s.subjectId,
          plan: s.plan,
          status: s.status,
        });

      const sellablePlan = (id: string): Plan => {
        const plan = catalog.getPlan(id);
        if (!plan) throw badRequest(`Unknown plan "${id}"`, { code: 'unknown_plan' });
        if (plan.priceCents === 0) {
          throw badRequest('The free plan needs no subscription; cancel to return to it', {
            code: 'unknown_plan',
          });
        }
        return plan;
      };

      /** The subject's live subscription, which a provider call is about to act on. */
      const liveSubscription = async (subject: Subject): Promise<svc.Subscription> => {
        const existing = await svc.getSubscription(db, subject);
        if (!existing || !svc.isLive(existing)) {
          throw new svc.BillingError('NO_SUBSCRIPTION', 'There is no active subscription.');
        }
        if (existing.provider !== provider.name) {
          throw conflict('This subscription was created with another billing provider', {
            code: 'provider_mismatch',
          });
        }
        return existing;
      };

      const handlers: Handlers = {
        async listPlans() {
          return catalog.plans.map(toPlan);
        },

        async getConfig() {
          return { provider: provider.name, portal: provider.hasPortal };
        },

        async getSubscription({ req }) {
          const found = await svc.getSubscription(db, subjectOf(req));
          return found ? toSubscription(found) : null;
        },

        async subscribe({ req, body }) {
          const subject = subjectOf(req);
          const plan = sellablePlan(body.plan);
          const existing = await svc.getSubscription(db, subject);
          if (existing && svc.isLive(existing)) {
            throw new svc.BillingError(
              'ALREADY_SUBSCRIBED',
              'Already subscribed; change the plan.'
            );
          }
          const outcome = await provider.createCheckout({
            subject,
            plan,
            email: identity.get(req).user?.email ?? null,
            providerCustomerId: existing?.providerCustomerId ?? null,
            successUrl: `${appUrl}/settings/billing?checkout=success`,
            cancelUrl: `${appUrl}/settings/billing?checkout=canceled`,
          });
          // Stripe activates the plan later, from its webhook; nothing changes yet.
          if (outcome.type === 'redirect') return { checkoutUrl: outcome.url };
          return toSubscription(
            await svc.activateSubscription(
              db,
              subject,
              {
                plan: plan.id,
                provider: provider.name,
                providerCustomerId: outcome.providerCustomerId,
                providerSubscriptionId: outcome.providerSubscriptionId,
                currentPeriodEnd: outcome.currentPeriodEnd,
                invoice: outcome.invoice,
              },
              emitChanged
            )
          );
        },

        async changePlan({ req, body }) {
          const subject = subjectOf(req);
          const plan = sellablePlan(body.plan);
          const existing = await liveSubscription(subject);
          if (existing.plan === plan.id) {
            throw new svc.BillingError('SAME_PLAN', 'The subscription is already on this plan.');
          }
          const outcome = await provider.changePlan(existing, plan);
          return toSubscription(
            await svc.changePlan(
              db,
              subject,
              { plan: plan.id, invoice: outcome.invoice },
              emitChanged
            )
          );
        },

        async cancel({ req }) {
          const subject = subjectOf(req);
          const existing = await liveSubscription(subject);
          if (existing.cancelAtPeriodEnd) {
            throw new svc.BillingError('ALREADY_CANCELING', 'The subscription already ends.');
          }
          await provider.cancel(existing);
          return toSubscription(await svc.setCancelAtPeriodEnd(db, subject, true, emitChanged));
        },

        async resume({ req }) {
          const subject = subjectOf(req);
          const existing = await liveSubscription(subject);
          if (!existing.cancelAtPeriodEnd) {
            throw new svc.BillingError('NOT_CANCELING', 'The subscription is not set to end.');
          }
          await provider.resume(existing);
          return toSubscription(await svc.setCancelAtPeriodEnd(db, subject, false, emitChanged));
        },

        async listInvoices({ req }) {
          return (await svc.listInvoices(db, subjectOf(req))).map(toInvoice);
        },

        async portal({ req }) {
          const subject = subjectOf(req);
          if (!provider.hasPortal) {
            throw badRequest('The customer portal is not available without a payment provider', {
              code: 'not_available',
            });
          }
          const existing = await svc.getSubscription(db, subject);
          if (!existing?.providerCustomerId) {
            throw badRequest('Subscribe first: there is no billing account yet', {
              code: 'no_customer',
            });
          }
          const url = await provider.createPortalSession({
            providerCustomerId: existing.providerCustomerId,
            returnUrl: `${appUrl}/settings/billing`,
          });
          return { url };
        },

        async webhook({ req }) {
          // The signature covers the exact bytes the provider sent; a re-serialized parsed body
          // would not verify. The framework keeps those bytes on every transport.
          const raw: unknown = req.rawBody;
          if (!Buffer.isBuffer(raw) || raw.length === 0) {
            throw badRequest('Empty webhook body', { code: 'invalid_signature' });
          }
          const event = provider.verifyWebhook(raw, headerValue(req, provider.signatureHeader));
          if (event) {
            // The job is enqueued in the transaction that stores the event, then the provider
            // gets its 200 at once; applying the event happens in the worker. A repeat delivery
            // stores nothing and enqueues nothing.
            await svc.storeWebhookEvent(db, event, async (tx, stored) => {
              await queue.enqueue(
                PROCESS_WEBHOOK,
                { eventId: stored.id },
                {
                  tx,
                  dedupeKey: `${PROCESS_WEBHOOK}:${stored.id}`,
                  maxAttempts: WEBHOOK_MAX_ATTEMPTS,
                }
              );
            });
          }
          return { received: true };
        },
      };

      ctx.routes(contract, withHttpErrors(handlers));

      // ---- background work -----------------------------------------------------------------

      ctx.worker(PROCESS_WEBHOOK, async job => {
        const { eventId } = job.payload as { eventId: string };
        try {
          await svc.processWebhookEvent(db, eventId, emitChanged);
        } catch (error) {
          if (
            error instanceof svc.BillingError &&
            error.code === 'SUBSCRIPTION_NOT_FOUND' &&
            job.attempt >= WEBHOOK_MAX_ATTEMPTS
          ) {
            throw new Error(
              `Giving up on webhook event ${eventId} after ${job.attempt} attempts: ${error.message} ` +
                'The event that creates that subscription never arrived, or the subscription ' +
                'belongs to another system.'
            );
          }
          throw error;
        }
      });

      ctx.job('billing.expire-subscriptions', { every: '1h' }, async () => {
        const ended = await svc.expireSubscriptions(db, emitChanged);
        if (ended > 0) ctx.log.info(`Ended ${ended} subscriptions that ran out of period`);
      });
    },
  });
}

export default createBillingModule();
