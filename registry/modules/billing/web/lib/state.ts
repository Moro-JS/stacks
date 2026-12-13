import type { Subscription as Sub } from '@modules/billing-contract';

/** The plan every subject has when it has no live subscription. Matches the server's catalogue. */
export const FREE_PLAN = 'free';

/** Mirrors the server: live while active, trialing or past due, until a scheduled end passes. */
export function isLive(sub: Sub | null, now: number = Date.now()): sub is Sub {
  if (!sub || !['active', 'trialing', 'past_due'].includes(sub.status)) return false;
  const end = sub.currentPeriodEnd ? Date.parse(sub.currentPeriodEnd) : null;
  return !(sub.cancelAtPeriodEnd && end !== null && end <= now);
}

export function effectivePlan(sub: Sub | null): string {
  return isLive(sub) ? sub.plan : FREE_PLAN;
}
