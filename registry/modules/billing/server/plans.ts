// The plan catalogue. It is plain source the project owns: edit it to sell something else.
// Prices are in the smallest currency unit (2000 = 20.00). A limit of `null` is unlimited.

export interface Plan {
  /** Stored in the database and sent to the provider; never rename one that has subscribers. */
  id: string;
  /** Message key for the display name, resolved by the front end's catalogue. */
  nameKey: string;
  /** Per month, in the smallest currency unit. */
  priceCents: number;
  currency: string;
  features: readonly string[];
  limits: Readonly<Record<string, number | null>>;
}

export const FREE_PLAN = 'free';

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

export function getPlan(id: string): Plan | null {
  return plans.find(plan => plan.id === id) ?? null;
}

/** The plan a subject has when it has no live subscription. */
export function freePlan(): Plan {
  const plan = getPlan(FREE_PLAN);
  if (!plan) throw new Error('billing: the plan catalogue must contain a "free" plan');
  return plan;
}

export function planHasFeature(id: string, feature: string): boolean {
  return getPlan(id)?.features.includes(feature) ?? false;
}

/** A plan's numeric limit; `null` when it is unlimited or the plan does not name the limit. */
export function planLimit(id: string, name: string): number | null {
  const limits = getPlan(id)?.limits;
  return limits && Object.prototype.hasOwnProperty.call(limits, name) ? limits[name]! : null;
}
