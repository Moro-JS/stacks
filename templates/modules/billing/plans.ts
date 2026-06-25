// Default subscription plans. These are the source of truth for what a user can
// subscribe to — `subscribe`/`requirePlan` validate against these ids. Prices are
// in the smallest currency unit (cents): 2000 = $20.00. Override by editing this
// array (or replace it wholesale) to match your product.
export interface Plan {
  id: string;
  name: string;
  /** Price in cents (e.g. 2000 = $20.00). 0 = free. */
  price: number;
  /** Billing interval. Stripe Checkout maps this to a recurring price. */
  interval: 'month';
  features: string[];
}

export const PLANS: Plan[] = [
  {
    id: 'free',
    name: 'Free',
    price: 0,
    interval: 'month',
    features: ['Community support', '1 project', 'Basic usage'],
  },
  {
    id: 'pro',
    name: 'Pro',
    price: 2000, // $20/mo
    interval: 'month',
    features: ['Email support', 'Unlimited projects', 'Advanced features', 'API access'],
  },
  {
    id: 'team',
    name: 'Team',
    price: 5000, // $50/mo
    interval: 'month',
    features: ['Priority support', 'Everything in Pro', 'Team seats', 'SSO', 'Audit logs'],
  },
];

/** Look up a plan by id. Returns undefined for unknown ids (callers must validate). */
export function getPlan(id: string): Plan | undefined {
  return PLANS.find(p => p.id === id);
}
