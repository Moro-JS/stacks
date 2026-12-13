'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { Notice } from '@stack/ui/components/notice';
import { billingApi, useBillingAction } from '../lib/use-billing-action';

/** Subscribe to a plan, or switch the live subscription to it. */
export function PlanButton({
  plan,
  planName,
  mode,
}: {
  plan: string;
  planName: string;
  mode: 'subscribe' | 'change';
}) {
  const t = useT();
  const { run, pending, error } = useBillingAction();
  const label = t(mode === 'subscribe' ? 'billing.action.subscribe' : 'billing.action.change', {
    plan: planName,
  });
  return (
    <>
      <Button
        variant={mode === 'subscribe' ? 'default' : 'outline'}
        disabled={pending}
        aria-label={label}
        onClick={() =>
          run(async () => {
            if (mode === 'change') {
              await billingApi.changePlan({ body: { plan } });
              return;
            }
            const result = await billingApi.subscribe({ body: { plan } });
            // A hosted checkout answers with where to pay; the plan starts after the provider confirms.
            if ('checkoutUrl' in result) {
              window.location.assign(result.checkoutUrl);
              return false;
            }
          })
        }
      >
        {pending ? t('billing.action.working') : label}
      </Button>
      {error ? <Notice variant="destructive">{error}</Notice> : null}
    </>
  );
}
