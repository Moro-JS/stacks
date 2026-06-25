// Real Stripe integration — only loaded when STRIPE_SECRET_KEY is set (mode==='stripe').
// The `stripe` package is an OPTIONAL dependency: it's imported lazily so MOCK mode
// works with zero extra installs. If you switch to stripe mode without installing it,
// loadStripe() throws a clear, actionable error.
import { billingConfig } from './config.js';

// Indirect dynamic import so the TypeScript compiler doesn't try to resolve the
// optional `stripe` package at build time (it's only needed in stripe mode).
const dynamicImport = new Function('m', 'return import(m)') as (m: string) => Promise<any>;

/**
 * Lazily import the `stripe` SDK and return a configured client. Throws a friendly
 * error if the package isn't installed (it's optional) or the key isn't set.
 */
export async function loadStripe(): Promise<any> {
  if (!billingConfig.stripeSecretKey) {
    throw new Error('[billing] STRIPE_SECRET_KEY is not set — cannot use Stripe mode.');
  }
  let Stripe: any;
  try {
    Stripe = (await dynamicImport('stripe')).default;
  } catch {
    throw new Error(
      "[billing] The 'stripe' package is not installed. Run `npm install stripe` to enable Stripe mode."
    );
  }
  return new Stripe(billingConfig.stripeSecretKey);
}

/**
 * Create a Stripe Checkout Session for a plan and return its hosted URL. We build
 * the line item from `price_data` inline so you don't have to pre-create Prices in
 * the Stripe dashboard — the plan's `price` (in cents) and id drive it. Recurring
 * (`mode: 'subscription'`) so it bills monthly; the `interval` matches our plans.
 */
export async function createCheckoutSession(input: {
  stripe: any;
  userEmail: string;
  planId: string;
  planName: string;
  priceAmount: number; // cents
  successUrl: string;
  cancelUrl: string;
  userId: string;
}): Promise<string> {
  const session = await input.stripe.checkout.sessions.create({
    mode: 'subscription',
    customer_email: input.userEmail,
    line_items: [
      {
        price_data: {
          currency: 'usd',
          product_data: { name: input.planName },
          unit_amount: input.priceAmount,
          recurring: { interval: 'month' },
        },
        quantity: 1,
      },
    ],
    // Carried through to the webhook so we can attribute the subscription back to
    // the right user/plan when checkout.session.completed fires.
    client_reference_id: input.userId,
    metadata: { userId: input.userId, planId: input.planId },
    subscription_data: {
      metadata: { userId: input.userId, planId: input.planId },
    },
    success_url: input.successUrl,
    cancel_url: input.cancelUrl,
  });
  return session.url as string;
}

/**
 * Cancel a subscription at period end (graceful — the user keeps access until the
 * current period ends). Use `stripe.subscriptions.cancel(id)` for an immediate cancel.
 */
export async function cancelStripeSubscription(input: {
  stripe: any;
  stripeSubscriptionId: string;
}): Promise<any> {
  return input.stripe.subscriptions.update(input.stripeSubscriptionId, {
    cancel_at_period_end: true,
  });
}

/**
 * Create a Stripe Billing Portal session and return its hosted URL. The portal lets
 * the customer manage payment methods, view invoices, and change/cancel their plan
 * self-service. Requires the customer's Stripe id (from the stored subscription) and
 * a return URL Stripe sends them back to when they're done.
 */
export async function createBillingPortalSession(input: {
  stripe: any;
  customerId: string;
  returnUrl: string;
}): Promise<string> {
  const session = await input.stripe.billingPortal.sessions.create({
    customer: input.customerId,
    return_url: input.returnUrl,
  });
  return session.url as string;
}

/**
 * Verify and parse a webhook payload. Throws if the signature doesn't match the
 * configured secret — never trust an unverified event. `payload` must be the RAW
 * request body (string/Buffer), not the parsed JSON.
 */
export function constructWebhookEvent(input: {
  stripe: any;
  payload: string | Buffer;
  signature: string;
  secret: string;
}): any {
  return input.stripe.webhooks.constructEvent(input.payload, input.signature, input.secret);
}
