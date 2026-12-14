import { createServerClient } from '@morojs/client/http';
import { getLocale, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { StatusBadge } from '@stack/ui/components/status-badge';
import { buttonVariants } from '@stack/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@stack/ui/components/card';
import Link from 'next/link';
import { contract } from '@modules/billing-contract';
import { formatDate } from '../lib/format';
import { effectivePlan, isLive } from '../lib/state';

const BADGE = {
  active: 'success',
  trialing: 'info',
  past_due: 'warning',
  canceled: 'neutral',
  incomplete: 'warning',
} as const;

/** Fills `dashboard.cards`: the plan at a glance and a way to the billing page. */
export default async function BillingCard() {
  const [t, locale] = [await getT(), await getLocale()];
  const api = createServerClient({ billing: contract }, await serverClientOptions());
  let body: React.ReactNode;
  try {
    const [subscription, plans] = await Promise.all([
      api.billing.getSubscription(),
      api.billing.listPlans(),
    ]);
    const live = isLive(subscription);
    const planId = effectivePlan(subscription);
    const plan = plans.find(p => p.id === planId);
    const end = subscription?.currentPeriodEnd
      ? formatDate(subscription.currentPeriodEnd, locale)
      : null;
    body = (
      <div className="grid gap-2 text-sm">
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{t('billing.card.plan')}</span>
          <span className="font-medium">{plan ? t(plan.nameKey) : planId}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <StatusBadge tone={live ? BADGE[subscription.status] : 'neutral'}>
            {live ? t(`billing.status.${subscription.status}`) : t('billing.status.active')}
          </StatusBadge>
          {live && end ? (
            <span className="text-muted-foreground">
              {subscription.cancelAtPeriodEnd
                ? t('billing.current.ends', { date: end })
                : t('billing.current.renews', { date: end })}
            </span>
          ) : null}
        </div>
      </div>
    );
  } catch {
    body = <p className="text-sm text-muted-foreground">{t('billing.card.unavailable')}</p>;
  }
  return (
    <Card data-billing-card>
      <CardHeader>
        <CardTitle>{t('billing.card.title')}</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4">
        {body}
        <div>
          <Link
            href="/settings/billing"
            className={buttonVariants({ variant: 'outline', size: 'sm' })}
          >
            {t('billing.card.manage')}
          </Link>
        </div>
      </CardContent>
    </Card>
  );
}
