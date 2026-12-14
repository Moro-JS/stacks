'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { Notice } from '@stack/ui/components/notice';
import { billingApi, useBillingAction } from '../lib/use-billing-action';

/** Opens the payment provider's page for card details and invoices (not offered in test mode). */
export function PortalButton() {
  const t = useT();
  const { run, pending, error } = useBillingAction();
  return (
    <div className="grid gap-2">
      <div>
        <Button
          variant="outline"
          disabled={pending}
          onClick={() =>
            run(async () => {
              const { url } = await billingApi.portal();
              window.location.assign(url);
              return false;
            })
          }
        >
          {pending ? t('billing.action.working') : t('billing.action.portal')}
        </Button>
      </div>
      {error ? <Notice variant="destructive">{error}</Notice> : null}
    </div>
  );
}
