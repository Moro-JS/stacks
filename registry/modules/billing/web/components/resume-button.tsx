'use client';
import { useT } from '@morojs/stacks/web/react';
import { Alert, Button } from '@stack/ui';
import { billingApi, useBillingAction } from '../lib/use-billing-action';

export function ResumeButton() {
  const t = useT();
  const { run, pending, error } = useBillingAction();
  return (
    <div className="grid gap-2">
      <div>
        <Button
          disabled={pending}
          onClick={() =>
            run(async () => {
              await billingApi.resume();
            })
          }
        >
          {pending ? t('billing.action.working') : t('billing.action.resume')}
        </Button>
      </div>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
    </div>
  );
}
