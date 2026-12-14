'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { Notice } from '@stack/ui/components/notice';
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
      {error ? <Notice variant="destructive">{error}</Notice> : null}
    </div>
  );
}
