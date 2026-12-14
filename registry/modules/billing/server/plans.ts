// The plan catalog and the module's options. The plans below are only the defaults: sell
// something else by setting `modules.billing.plans` in `apps/api/src/stack.config.ts`, which
// replaces this list. Prices are in the smallest currency unit (2000 = 20.00). A limit of `null`
// is unlimited.
import { z } from 'zod';

/**
 * One plan. `id` is stored in the database and sent to the provider, so never rename one that
 * has subscribers. `nameKey` is a message key for the display name, resolved by the front end's
 * catalog (add the text in `apps/web/messages/en.json`). `priceCents` is per month.
 * `stripePriceId` is the Stripe price sold as this plan; it falls back to
 * `BILLING_STRIPE_PRICE_<ID>` (declared for pro and team).
 */
export const planSchema = z.object({
  id: z
    .string()
    .regex(
      /^[a-z][a-z0-9_-]*$/,
      'must be lower case letters, digits, "-" or "_", starting with a letter'
    ),
  nameKey: z.string().min(1),
  priceCents: z.number().int().min(0),
  currency: z.string().regex(/^[a-z]{3}$/, 'must be a lower case three-letter currency code'),
  features: z.array(z.string().min(1)).default([]),
  limits: z.record(z.string(), z.number().int().min(0).nullable()).default({}),
  stripePriceId: z.string().min(1).optional(),
});

export type Plan = z.output<typeof planSchema>;

export const FREE_PLAN = 'free';

/** What is sold when the app sets no `plans` option. */
export const plans: readonly Plan[] = [
  {
    id: 'free',
    nameKey: 'billing.plan.free',
    priceCents: 0,
    currency: 'usd',
    features: ['community-support'],
    limits: { seats: 1, projects: 1 },
  },
  {
    id: 'pro',
    nameKey: 'billing.plan.pro',
    priceCents: 2000,
    currency: 'usd',
    features: ['community-support', 'email-support', 'api-access'],
    limits: { seats: 5, projects: null },
  },
  {
    id: 'team',
    nameKey: 'billing.plan.team',
    priceCents: 5000,
    currency: 'usd',
    features: [
      'community-support',
      'email-support',
      'api-access',
      'priority-support',
      'sso',
      'audit-logs',
    ],
    limits: { seats: 25, projects: null },
  },
];

/** What the app can set under `modules.billing` in `stack.config.ts`. */
export const optionsSchema = z
  .object({
    /** The catalog. It must contain a `free` plan priced 0, the plan of anyone without a subscription. */
    plans: z
      .array(planSchema)
      .min(1)
      .default(() => plans.map(p => ({ ...p, features: [...p.features], limits: { ...p.limits } })))
      .superRefine((list, ctx) => {
        const seen = new Set<string>();
        for (const [i, plan] of list.entries()) {
          if (seen.has(plan.id)) {
            ctx.addIssue({
              code: 'custom',
              path: [i, 'id'],
              message: `"${plan.id}" is listed twice`,
            });
          }
          seen.add(plan.id);
        }
        const free = list.find(p => p.id === FREE_PLAN);
        if (!free) {
          ctx.addIssue({
            code: 'custom',
            message: `needs a plan with id "${FREE_PLAN}": it is the plan of anyone without a subscription`,
          });
        } else if (free.priceCents !== 0) {
          ctx.addIssue({
            code: 'custom',
            path: [list.indexOf(free), 'priceCents'],
            message: `the "${FREE_PLAN}" plan must cost 0`,
          });
        }
      }),
  })
  .prefault({});

export type BillingOptions = z.output<typeof optionsSchema>;

/** The lookups of one catalog, built from the configured plans. */
export interface Catalog {
  plans: readonly Plan[];
  getPlan(id: string): Plan | null;
  /** The plan a subject has when it has no live subscription. */
  freePlan(): Plan;
  hasFeature(id: string, feature: string): boolean;
  /** A plan's numeric limit; `null` when it is unlimited or the plan does not name the limit. */
  limit(id: string, name: string): number | null;
}

export function createCatalog(list: readonly Plan[]): Catalog {
  const getPlan = (id: string): Plan | null => list.find(plan => plan.id === id) ?? null;
  return {
    plans: list,
    getPlan,
    freePlan() {
      const plan = getPlan(FREE_PLAN);
      if (!plan) throw new Error('billing: the plan catalog must contain a "free" plan');
      return plan;
    },
    hasFeature: (id, feature) => getPlan(id)?.features.includes(feature) ?? false,
    limit(id, name) {
      const limits = getPlan(id)?.limits;
      return limits && Object.prototype.hasOwnProperty.call(limits, name) ? limits[name]! : null;
    },
  };
}
