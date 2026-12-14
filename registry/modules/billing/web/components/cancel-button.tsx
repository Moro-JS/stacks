'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { DialogCloseButton } from '@stack/ui/components/dialog-close-button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@stack/ui/components/dialog';
import { Notice } from '@stack/ui/components/notice';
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
      <DialogTrigger render={<Button variant="outline" />}>
        {t('billing.action.cancel')}
      </DialogTrigger>
      <DialogContent showCloseButton={false}>
        <DialogCloseButton label={t('billing.cancel.close')} />
        <DialogHeader>
          <DialogTitle>{t('billing.cancel.title')}</DialogTitle>
          <DialogDescription>
            {endsOn
              ? t('billing.cancel.body', { plan: planName, date: endsOn })
              : t('billing.cancel.bodyNoDate', { plan: planName })}
          </DialogDescription>
        </DialogHeader>
        {error ? <Notice variant="destructive">{error}</Notice> : null}
        <DialogFooter>
          <DialogClose render={<Button variant="outline" disabled={pending} />}>
            {t('billing.cancel.keep')}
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
