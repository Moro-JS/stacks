import { createServerClient } from '@morojs/client/http';
import { hasPermission } from '@morojs/stacks/web';
import { getLocale, getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { StatusBadge } from '@stack/ui/components/status-badge';
import { Card, CardContent } from '@stack/ui/components/card';
import { EmptyState } from '@stack/ui/components/empty-state';
import { Notice } from '@stack/ui/components/notice';
import { PageHeader } from '@stack/ui/components/page-header';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import { contract } from '@modules/billing-contract';
import { CancelButton } from '../components/cancel-button';
import { PlanButton } from '../components/plan-button';
import { PlanCard } from '../components/plan-card';
import { PortalButton } from '../components/portal-button';
import { ResumeButton } from '../components/resume-button';
import { formatDate, formatMoney } from '../lib/format';
import { effectivePlan, isLive } from '../lib/state';

const STATUS_VARIANT = {
  active: 'success',
  trialing: 'info',
  past_due: 'warning',
  canceled: 'neutral',
  incomplete: 'warning',
} as const;
const INVOICE_VARIANT = { paid: 'success', open: 'warning', void: 'neutral' } as const;

export default async function BillingSettingsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const [t, locale, session] = [await getT(), await getLocale(), await getSession()];
  const api = createServerClient({ billing: contract }, await serverClientOptions());
  const [config, subscription, plans, invoices] = await Promise.all([
    api.billing.getConfig(),
    api.billing.getSubscription(),
    api.billing.listPlans(),
    api.billing.listInvoices(),
  ]);
  // Presentation only: the api refuses a manage call from a caller without the permission.
  const canManage = hasPermission(session, 'billing:manage');
  const checkout = (await searchParams)?.checkout;

  const live = isLive(subscription);
  const currentId = effectivePlan(subscription);
  const current = plans.find(p => p.id === currentId);
  const currentName = current ? t(current.nameKey) : currentId;
  const end = subscription?.currentPeriodEnd
    ? formatDate(subscription.currentPeriodEnd, locale)
    : null;
  const canceling = live && subscription.cancelAtPeriodEnd;

  return (
    <>
      <PageHeader title={t('billing.page.title')} description={t('billing.page.description')} />
      <div className="grid gap-8">
        {config.provider === 'mock' ? (
          <Notice variant="info" title={t('billing.mock.notice.title')}>
            {t('billing.mock.notice')}
          </Notice>
        ) : null}
        {/* `cancelled` is what a checkout started by billing 1.0 sends back; it keeps working. */}
        {checkout === 'success' || checkout === 'canceled' || checkout === 'cancelled' ? (
          <Notice variant={checkout === 'success' ? 'success' : 'info'}>
            {t(checkout === 'success' ? 'billing.checkout.success' : 'billing.checkout.cancelled')}
          </Notice>
        ) : null}

        <section aria-labelledby="billing-current" className="grid gap-3">
          <h2 id="billing-current" className="text-lg font-semibold">
            {t('billing.current.title')}
          </h2>
          <Card>
            <CardContent className="grid gap-4">
              <div className="flex flex-wrap items-center gap-3">
                <span className="text-xl font-semibold" data-testid="current-plan">
                  {currentName}
                </span>
                <StatusBadge tone={live ? STATUS_VARIANT[subscription.status] : 'neutral'}>
                  {live ? t(`billing.status.${subscription.status}`) : t('billing.status.active')}
                </StatusBadge>
              </div>
              {canceling ? (
                <Notice variant="warning" title={t('billing.canceling.title')}>
                  {end
                    ? t('billing.canceling.body', { plan: currentName, date: end })
                    : t('billing.canceling.bodyNoDate', { plan: currentName })}
                </Notice>
              ) : live && end ? (
                <p className="text-sm text-muted-foreground">
                  {t('billing.current.renews', { date: end })}
                </p>
              ) : subscription && end && !live ? (
                <p className="text-sm text-muted-foreground">
                  {t('billing.current.ended', { date: end })}
                </p>
              ) : (
                <p className="text-sm text-muted-foreground">{t('billing.current.free')}</p>
              )}
              {live && subscription.status === 'past_due' ? (
                <Notice variant="warning">{t('billing.current.pastDue')}</Notice>
              ) : null}
              {subscription?.status === 'incomplete' ? (
                <Notice variant="info">{t('billing.current.incomplete')}</Notice>
              ) : null}
              {canManage && live ? (
                <div className="flex flex-wrap items-start gap-3">
                  {canceling ? (
                    <ResumeButton />
                  ) : (
                    <CancelButton planName={currentName} endsOn={end} />
                  )}
                  {config.portal ? <PortalButton /> : null}
                </div>
              ) : null}
            </CardContent>
          </Card>
        </section>

        <section aria-labelledby="billing-plans" className="grid gap-3">
          <div>
            <h2 id="billing-plans" className="text-lg font-semibold">
              {t('billing.plans.title')}
            </h2>
            {canManage ? (
              <p className="text-sm text-muted-foreground">{t('billing.plans.description')}</p>
            ) : null}
          </div>
          <ul className="grid gap-4 md:grid-cols-3">
            {plans.map(plan => {
              const isCurrent = plan.id === currentId;
              // The free plan is what remains after canceling, so it has no button of its own.
              const action =
                canManage && !isCurrent && plan.priceCents > 0 ? (
                  <PlanButton
                    plan={plan.id}
                    planName={t(plan.nameKey)}
                    mode={live ? 'change' : 'subscribe'}
                  />
                ) : undefined;
              return <PlanCard key={plan.id} plan={plan} current={isCurrent} action={action} />;
            })}
          </ul>
        </section>

        <section aria-labelledby="billing-invoices" className="grid gap-3">
          <h2 id="billing-invoices" className="text-lg font-semibold">
            {t('billing.invoices.title')}
          </h2>
          {invoices.length === 0 ? (
            <EmptyState
              title={t('billing.invoices.empty.title')}
              description={t('billing.invoices.empty.description')}
            />
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>{t('billing.invoices.date')}</TableHead>
                  <TableHead>{t('billing.invoices.amount')}</TableHead>
                  <TableHead>{t('billing.invoices.status')}</TableHead>
                  <TableHead>{t('billing.invoices.link')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoices.map(invoice => (
                  <TableRow key={invoice.id} data-invoice={invoice.id}>
                    <TableCell>{formatDate(invoice.issuedAt, locale)}</TableCell>
                    <TableCell>{formatMoney(invoice.amount, invoice.currency, locale)}</TableCell>
                    <TableCell>
                      <StatusBadge tone={INVOICE_VARIANT[invoice.status]}>
                        {t(`billing.invoice.status.${invoice.status}`)}
                      </StatusBadge>
                    </TableCell>
                    <TableCell>
                      {invoice.hostedUrl ? (
                        <a
                          href={invoice.hostedUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-primary underline-offset-4 hover:underline"
                        >
                          {t('billing.invoices.view')}
                        </a>
                      ) : (
                        <span className="text-muted-foreground">{t('billing.invoices.none')}</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </section>
      </div>
    </>
  );
}
