'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { DialogCloseButton } from '@stack/ui/components/dialog-close-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@stack/ui/components/dialog';
import { Notice } from '@stack/ui/components/notice';
import { useState, type ReactElement, type ReactNode } from 'react';
import { errorKey } from '../lib/errors';

/**
 * Asks before a destructive action. A failure stays inside the dialog, where the person is
 * looking, and the dialog closes only when the action succeeded.
 */
export function ConfirmDialog({
  trigger,
  title,
  description,
  confirmLabel,
  onConfirm,
}: {
  trigger: ReactNode;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => Promise<void>;
}) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await onConfirm();
      setOpen(false);
    } catch (err) {
      setError(errorKey(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={next => {
        if (busy) return;
        setOpen(next);
        if (next) setError(null);
      }}
    >
      <DialogTrigger render={trigger as ReactElement} />
      <DialogContent showCloseButton={false}>
        <DialogCloseButton label={t('tenancy.dialog.close')} />
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {error ? <Notice variant="destructive">{t(error)}</Notice> : null}
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
            {t('tenancy.dialog.cancel')}
          </Button>
          <Button variant="destructive" disabled={busy} onClick={confirm}>
            {busy ? t('tenancy.dialog.working') : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
