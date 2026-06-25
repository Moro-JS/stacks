// Billing configuration — read from env with sensible dev defaults so the module
// works out of the box in MOCK mode (zero infra). Set STRIPE_SECRET_KEY to switch
// to real Stripe. Getters are lazy so env changes are picked up at call time.
export const billingConfig = {
  /** SQLite file for the subscriptions store. Point at a durable volume in prod. */
  get dbFile(): string {
    return process.env.BILLING_DB_FILE || './data/billing.db';
  },

  /** Stripe secret key. When set, the module runs in 'stripe' mode. */
  get stripeSecretKey(): string | undefined {
    return process.env.STRIPE_SECRET_KEY || undefined;
  },

  /** Stripe webhook signing secret (whsec_...). Required to verify webhooks. */
  get stripeWebhookSecret(): string | undefined {
    return process.env.STRIPE_WEBHOOK_SECRET || undefined;
  },

  /** Public URL of your app — used to derive Checkout success/cancel URLs. */
  get appUrl(): string {
    return process.env.APP_URL || 'http://localhost:3000';
  },

  /** Where Stripe redirects after a successful checkout. */
  get successUrl(): string {
    return process.env.BILLING_SUCCESS_URL || `${this.appUrl}/billing/success`;
  },

  /** Where Stripe redirects if the user cancels checkout. */
  get cancelUrl(): string {
    return process.env.BILLING_CANCEL_URL || `${this.appUrl}/billing/cancel`;
  },

  /**
   * 'stripe' when a secret key is configured, otherwise 'mock'. Mock mode
   * activates subscriptions instantly in the local store with no external calls.
   */
  get mode(): 'stripe' | 'mock' {
    return this.stripeSecretKey ? 'stripe' : 'mock';
  },
};
