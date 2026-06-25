// Billing routes mounted at /v1.0.0/billing/*. Registered via
// `registerBillingRoutes(app)` from your app entry. Works in two modes:
//   - mock   (default, zero infra): subscriptions activate instantly in the local store.
//   - stripe (STRIPE_SECRET_KEY set): real Checkout sessions + webhook-driven updates.
//
// The authenticated routes do NOT use a guard middleware (moro treats arg2 of
// app.post as the handler, not a guard). Instead each handler checks req.auth at the
// top — req.auth is populated by the auth module's authMiddleware on every request.
import { billingConfig } from './config.js';
import { getPlan, PLANS } from './plans.js';
import { store } from './store.js';
import {
  cancelStripeSubscription,
  constructWebhookEvent,
  createBillingPortalSession,
  createCheckoutSession,
  loadStripe,
} from './stripe.js';

const THIRTY_DAYS = 30 * 24 * 60 * 60 * 1000;

// Default state for a user who has never subscribed.
const DEFAULT_SUBSCRIPTION = { plan: 'free', status: 'none' as const };

/** Inline auth check for handler-style routes. Returns true if it already replied. */
function rejectIfUnauthed(req: any, res: any): boolean {
  if (!req.auth?.isAuthenticated) {
    res.status(401);
    return true;
  }
  return false;
}

export function registerBillingRoutes(app: any): void {
  // List available plans (public — used to render a pricing page).
  app.get('/v1.0.0/billing/plans', () => {
    return { success: true, data: PLANS };
  });

  // The current user's subscription (auth). Falls back to free/none if they've
  // never subscribed, so the client always gets a usable shape.
  app.get('/v1.0.0/billing/subscription', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };
    const sub = store.getByUser(req.auth.user.id);
    return { success: true, data: sub ?? DEFAULT_SUBSCRIPTION };
  });

  // Subscribe to a plan (auth). Body: { plan }.
  // mock   → activate immediately in the store, return the subscription.
  // stripe → create a Checkout Session, return its hosted URL (the webhook will
  //          activate the subscription once payment completes).
  app.post('/v1.0.0/billing/subscribe', async (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const { plan } = req.body ?? {};
    const planDef = plan ? getPlan(String(plan)) : undefined;
    if (!planDef) {
      res.status(400);
      return { success: false, error: 'Unknown plan' };
    }

    if (billingConfig.mode === 'stripe') {
      const stripe = await loadStripe();
      const url = await createCheckoutSession({
        stripe,
        userEmail: req.auth.user.email,
        userId: req.auth.user.id,
        planId: planDef.id,
        planName: planDef.name,
        priceAmount: planDef.price,
        successUrl: billingConfig.successUrl,
        cancelUrl: billingConfig.cancelUrl,
      });
      return { success: true, data: { url, mode: 'stripe' } };
    }

    // mock mode — instant activation, no external calls.
    const subscription = store.upsert({
      userId: req.auth.user.id,
      plan: planDef.id,
      status: 'active',
      currentPeriodEnd: Date.now() + THIRTY_DAYS,
    });
    // Record a paid invoice so the billing history isn't empty after subscribing.
    // (In stripe mode this comes from invoice.* webhooks instead.)
    store.createInvoice({
      userId: req.auth.user.id,
      amount: planDef.price,
      plan: planDef.id,
      status: 'paid',
      description: `Subscription to ${planDef.name}`,
    });
    return { success: true, data: { subscription, mode: 'mock' } };
  });

  // Cancel the current subscription (auth).
  // mock   → flip status to 'canceled' locally.
  // stripe → cancel at period end via the API (status is updated by the webhook).
  app.post('/v1.0.0/billing/cancel', async (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const sub = store.getByUser(req.auth.user.id);
    if (!sub || sub.status !== 'active') {
      res.status(400);
      return { success: false, error: 'No active subscription to cancel' };
    }

    if (billingConfig.mode === 'stripe' && sub.stripe_subscription_id) {
      const stripe = await loadStripe();
      await cancelStripeSubscription({
        stripe,
        stripeSubscriptionId: sub.stripe_subscription_id,
      });
      // The webhook (customer.subscription.deleted/updated) flips the local status;
      // reflect the request optimistically so the client gets immediate feedback.
      const updated = store.setStatus(req.auth.user.id, 'canceled');
      return { success: true, data: updated };
    }

    const updated = store.setStatus(req.auth.user.id, 'canceled');
    return { success: true, data: updated };
  });

  // The current user's invoices, newest first (auth). Drives a billing-history page.
  app.get('/v1.0.0/billing/invoices', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };
    const invoices = store.getInvoicesByUser(req.auth.user.id);
    return { success: true, data: invoices };
  });

  // Change plan — upgrade or downgrade (auth). Body: { plan }.
  // mock   → switch the subscription to the new plan (stays active) and record a
  //          paid invoice for the new plan's price.
  // stripe → swap the subscription's price. Kept minimal: it needs a pre-created
  //          Price id (or a price_data update) to be fully wired; we return a clear
  //          response rather than guessing at your Stripe price catalog.
  app.post('/v1.0.0/billing/change-plan', async (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    const { plan } = req.body ?? {};
    const planDef = plan ? getPlan(String(plan)) : undefined;
    if (!planDef) {
      res.status(400);
      return { success: false, error: 'Unknown plan' };
    }

    const sub = store.getByUser(req.auth.user.id);
    if (!sub || sub.status !== 'active') {
      res.status(400);
      return { success: false, error: 'No active subscription to change' };
    }

    if (billingConfig.mode === 'stripe' && sub.stripe_subscription_id) {
      // Real proration happens in Stripe when you update the subscription item's
      // price. That needs a Price id for the target plan (create Prices up front, or
      // pass price_data). Left intentionally minimal so it isn't subtly wrong:
      //
      //   const stripe = await loadStripe();
      //   const current = await stripe.subscriptions.retrieve(sub.stripe_subscription_id);
      //   await stripe.subscriptions.update(sub.stripe_subscription_id, {
      //     items: [{ id: current.items.data[0].id, price: '<price_id_for_plan>' }],
      //     proration_behavior: 'create_prorations',
      //   });
      //   // the customer.subscription.updated webhook then syncs the local plan/invoice.
      res.status(501);
      return {
        success: false,
        error: 'Plan change in Stripe mode requires a configured Price id for the target plan',
        mode: 'stripe',
      };
    }

    // mock mode — switch the plan immediately, keep it active, and bill it.
    const subscription = store.upsert({
      userId: req.auth.user.id,
      plan: planDef.id,
      status: 'active',
      currentPeriodEnd: Date.now() + THIRTY_DAYS,
    });
    store.createInvoice({
      userId: req.auth.user.id,
      amount: planDef.price,
      plan: planDef.id,
      status: 'paid',
      description: `Plan changed to ${planDef.name}`,
    });
    return { success: true, data: { subscription, mode: 'mock' } };
  });

  // Customer portal (auth). Lets the user self-manage billing.
  // stripe → create a Billing Portal session and return its hosted URL.
  // mock   → no portal exists; return a clear, non-error message.
  app.post('/v1.0.0/billing/portal', async (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };

    if (billingConfig.mode === 'stripe') {
      const sub = store.getByUser(req.auth.user.id);
      const customerId = sub?.stripe_customer_id;
      if (!customerId) {
        res.status(400);
        return { success: false, error: 'No Stripe customer on file — subscribe first' };
      }
      const stripe = await loadStripe();
      const url = await createBillingPortalSession({
        stripe,
        customerId,
        returnUrl: billingConfig.appUrl,
      });
      return { success: true, data: { url, mode: 'stripe' } };
    }

    return {
      success: true,
      data: { url: null, mode: 'mock', message: 'Customer portal requires Stripe mode' },
    };
  });

  // Usage / metering hook (auth). Returns the caller's current plan plus a usage
  // object — wire your real meters (API calls, seats, storage, …) in here. Kept as a
  // clean stub so it's obvious where to plug metering in.
  app.get('/v1.0.0/billing/usage', (req: any, res: any) => {
    if (rejectIfUnauthed(req, res)) return { success: false, error: 'Authentication required' };
    const sub = store.getByUser(req.auth.user.id) ?? DEFAULT_SUBSCRIPTION;
    return {
      success: true,
      data: {
        plan: sub.plan,
        status: sub.status,
        // TODO: wire your real meters here — e.g. count rows, sum API calls, etc.
        usage: {
          // apiCalls: 0,
          // seats: 0,
          // storageBytes: 0,
        },
      },
    };
  });

  // Stripe webhook (public). Verifies the signature and applies subscription changes
  // to the store. In mock mode there's nothing to verify — just acknowledge.
  // NOTE: signature verification needs the RAW body; if your app JSON-parses bodies
  // globally, exempt this path or capture req.rawBody so the signature stays valid.
  app.post('/v1.0.0/billing/webhook', async (req: any, res: any) => {
    if (billingConfig.mode !== 'stripe') {
      return { received: true };
    }

    const signature = req.headers?.['stripe-signature'];
    const secret = billingConfig.stripeWebhookSecret;
    if (!signature || !secret) {
      res.status(400);
      return { success: false, error: 'Missing Stripe signature or webhook secret' };
    }

    let event: any;
    try {
      const stripe = await loadStripe();
      // Prefer the raw body if available; fall back to re-serializing the parsed body.
      const payload = req.rawBody ?? JSON.stringify(req.body ?? {});
      event = constructWebhookEvent({ stripe, payload, signature, secret });
    } catch (err: any) {
      res.status(400);
      return { success: false, error: `Webhook signature verification failed: ${err?.message}` };
    }

    switch (event.type) {
      case 'checkout.session.completed': {
        // Payment succeeded — activate the subscription for the referenced user.
        const session = event.data.object;
        const userId = session.client_reference_id || session.metadata?.userId;
        const planId = session.metadata?.planId || 'pro';
        if (userId) {
          store.upsert({
            userId,
            plan: planId,
            status: 'active',
            currentPeriodEnd: null,
            stripeCustomerId: session.customer ?? null,
            stripeSubscriptionId: session.subscription ?? null,
          });
        }
        break;
      }
      case 'customer.subscription.updated': {
        // Status/renewal changed — sync it onto the matching row.
        const sub = event.data.object;
        const existing = store.getByStripeSubscription(sub.id);
        if (existing) {
          const status = sub.status === 'active' ? 'active' : sub.status === 'past_due' ? 'past_due' : 'canceled';
          store.upsert({
            userId: existing.user_id,
            plan: existing.plan,
            status,
            currentPeriodEnd: sub.current_period_end ? sub.current_period_end * 1000 : null,
            stripeSubscriptionId: sub.id,
          });
        }
        break;
      }
      case 'customer.subscription.deleted': {
        // Subscription fully canceled — mark the row canceled.
        const sub = event.data.object;
        const existing = store.getByStripeSubscription(sub.id);
        if (existing) store.setStatus(existing.user_id, 'canceled');
        break;
      }
      default:
        // Ignore other event types — acknowledge so Stripe stops retrying.
        break;
    }

    return { received: true };
  });

  (app.logger ?? console).info(
    '[billing] mounted at /v1.0.0/billing — plans, subscription, subscribe, change-plan, cancel, invoices, portal, usage, webhook'
  );
}
