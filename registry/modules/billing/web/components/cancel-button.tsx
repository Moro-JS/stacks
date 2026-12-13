'use client';
import { useT } from '@morojs/stacks/web/react';
import {
  Alert,
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@stack/ui';
import { useState } from 'react';
import { billingApi, useBillingAction } from '../lib/use-billing-action';

/** Asks first: cancelling schedules the end of the plan, which is easy to undo but easy to regret. */
export function CancelButton({ planName, endsOn }: { planName: string; endsOn: string | null }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const { run, pending, error, clear } = useBillingAction();
  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        // A dialog that is mid-request stays open so the outcome is not lost.
        if (pending) return;
        clear();
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">{t('billing.action.cancel')}</Button>
      </DialogTrigger>
      <DialogContent closeLabel={t('billing.cancel.close')}>
        <DialogHeader>
          <DialogTitle>{t('billing.cancel.title')}</DialogTitle>
          <DialogDescription>
            {endsOn
              ? t('billing.cancel.body', { plan: planName, date: endsOn })
              : t('billing.cancel.bodyNoDate', { plan: planName })}
          </DialogDescription>
        </DialogHeader>
        {error ? <Alert variant="destructive">{error}</Alert> : null}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline" disabled={pending}>
              {t('billing.cancel.keep')}
            </Button>
          </DialogClose>
          <Button
            variant="destructive"
            disabled={pending}
            onClick={async () => {
              const done = await run(async () => {
                await billingApi.cancel();
              });
              if (done) setOpen(false);
            }}
          >
            {pending ? t('billing.action.working') : t('billing.cancel.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
