import { getLocale, getT } from '@morojs/stacks/web/react';
import { Badge } from '@stack/ui/components/badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
} from '@stack/ui/components/card';
import type { ReactNode } from 'react';
import type { Plan } from '@modules/billing-contract';
import { formatMoney, formatNumber } from '../lib/format';

/**
 * One plan of the catalogue: name, price, features and limits. The words for a feature and a
 * limit are message keys derived from the ids the catalogue sends (`billing.feature.<id>`,
 * `billing.limit.<name>`), so selling something else means editing the catalogue and the text.
 */
export async function PlanCard({
  plan,
  current = false,
  action,
}: {
  plan: Plan;
  current?: boolean;
  action?: ReactNode;
}) {
  const [t, locale] = [await getT(), await getLocale()];
  const price =
    plan.priceCents === 0
      ? t('billing.price.free')
      : t('billing.price.perMonth', { price: formatMoney(plan.priceCents, plan.currency, locale) });
  return (
    <li data-plan={plan.id} data-current={current ? 'true' : undefined} className="flex">
      <Card className={`flex w-full flex-col ${current ? 'border-primary' : ''}`}>
        <CardHeader>
          <div className="flex items-center justify-between gap-2">
            <CardTitle>{t(plan.nameKey)}</CardTitle>
            {current ? <Badge>{t('billing.current.badge')}</Badge> : null}
          </div>
          <CardDescription className="text-lg font-semibold text-foreground">
            {price}
          </CardDescription>
        </CardHeader>
        <CardContent className="flex-1">
          <ul className="grid gap-1.5 text-sm" aria-label={t('billing.plan.features')}>
            {plan.features.map(feature => (
              <li key={feature}>{t(`billing.feature.${feature}`)}</li>
            ))}
            {Object.entries(plan.limits).map(([name, value]) => (
              <li key={name} className="text-muted-foreground">
                {t(`billing.limit.${name}`, {
                  value: value === null ? t('billing.unlimited') : formatNumber(value, locale),
                })}
              </li>
            ))}
          </ul>
        </CardContent>
        {action ? <CardFooter className="flex-col items-stretch gap-2">{action}</CardFooter> : null}
      </Card>
    </li>
  );
}
