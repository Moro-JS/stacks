import { z } from 'zod';
import { defineContract } from '@morojs/client/contract';

export const SubjectKind = z.enum(['org', 'user']);
export const SubscriptionStatus = z.enum([
  'active',
  'trialing',
  'past_due',
  'canceled',
  'incomplete',
]);

export const Plan = z.object({
  id: z.string(),
  /** Message key of the display name. */
  nameKey: z.string(),
  priceCents: z.number().int(),
  currency: z.string(),
  features: z.array(z.string()),
  /** `null` is unlimited. */
  limits: z.record(z.string(), z.number().nullable()),
});

export const Subscription = z.object({
  id: z.string(),
  subjectKind: SubjectKind,
  subjectId: z.string(),
  plan: z.string(),
  status: SubscriptionStatus,
  provider: z.enum(['mock', 'stripe']),
  currentPeriodEnd: z.string().nullable(),
  /** True while the plan is kept until `currentPeriodEnd` and then ends. */
  cancelAtPeriodEnd: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const Invoice = z.object({
  id: z.string(),
  amount: z.number().int(),
  currency: z.string(),
  status: z.enum(['paid', 'open', 'void']),
  hostedUrl: z.string().nullable(),
  issuedAt: z.string(),
});

/** What the pages need to know about how billing is run. */
export const BillingConfig = z.object({
  provider: z.enum(['mock', 'stripe']),
  /** Whether `portal` can open a page where the customer manages payment details. */
  portal: z.boolean(),
});

export type Plan = z.infer<typeof Plan>;
export type Subscription = z.infer<typeof Subscription>;
export type Invoice = z.infer<typeof Invoice>;

export const ChoosePlan = z.object({ plan: z.string().trim().min(1).max(64) });
export const CheckoutRedirect = z.object({ checkoutUrl: z.string() });
export const PortalSession = z.object({ url: z.string() });

export const contract = defineContract({
  module: 'billing',
  routes: {
    listPlans: { method: 'GET', path: '/plans', auth: 'public', response: z.array(Plan) },
    // `provider` is `mock` when no payment is taken at all.
    getConfig: {
      method: 'GET',
      path: '/config',
      response: BillingConfig,
      permission: 'billing:read',
    },
    // `null` when the subject has never subscribed.
    getSubscription: {
      method: 'GET',
      path: '/subscription',
      response: Subscription.nullable(),
      permission: 'billing:read',
    },
    // The subscription in mock mode; `{ checkoutUrl }` when the provider needs a hosted checkout.
    // 400 `unknown_plan` (not in the catalogue, or free); 409 `already_subscribed`.
    subscribe: {
      method: 'POST',
      path: '/subscribe',
      body: ChoosePlan,
      response: z.union([Subscription, CheckoutRedirect]),
      permission: 'billing:manage',
    },
    // 400 `unknown_plan`, `not_subscribed`, `same_plan`; 409 `provider_mismatch`.
    changePlan: {
      method: 'POST',
      path: '/change-plan',
      body: ChoosePlan,
      response: Subscription,
      permission: 'billing:manage',
    },
    // Keeps the plan until the end of the paid period.
    // 400 `not_subscribed`; 409 `already_canceling`.
    cancel: {
      method: 'POST',
      path: '/cancel',
      response: Subscription,
      permission: 'billing:manage',
    },
    // 400 `not_subscribed`; 409 `not_canceling`.
    resume: {
      method: 'POST',
      path: '/resume',
      response: Subscription,
      permission: 'billing:manage',
    },
    listInvoices: {
      method: 'GET',
      path: '/invoices',
      response: z.array(Invoice),
      permission: 'billing:read',
    },
    // 400 `not_available` when the provider has no customer portal (mock mode); 400 `no_customer`
    // before the first Stripe checkout.
    portal: {
      method: 'POST',
      path: '/portal',
      response: PortalSession,
      permission: 'billing:manage',
    },
    // Called by the payment provider, authenticated by its signature over the raw body.
    // 400 `invalid_signature` when it does not verify (nothing is stored); 400 `not_available`
    // in mock mode. Features gated on a plan answer 403 `plan_required` (see entitlements).
    webhook: {
      method: 'POST',
      path: '/webhook',
      auth: 'public',
      response: z.object({ received: z.boolean() }),
    },
  },
  events: {
    'billing.subscription.changed': z.object({
      subjectKind: SubjectKind,
      subjectId: z.string(),
      plan: z.string(),
      status: SubscriptionStatus,
    }),
  },
});
