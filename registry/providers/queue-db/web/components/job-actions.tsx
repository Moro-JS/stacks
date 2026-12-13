'use client';
import { useT } from '@morojs/stacks/web/react';
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  toast,
} from '@stack/ui';
import { ApiError } from '@morojs/client/http';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { queueApi } from './client';

/** Retry and delete for one row. Both ask the api, then refresh the page's server data. */
export function JobActions({
  id,
  name,
  status,
}: {
  id: string;
  name: string;
  status: 'pending' | 'active' | 'done' | 'failed';
}) {
  const t = useT();
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const label = { name, id: id.slice(0, 8) };

  async function run(action: () => Promise<unknown>, done: string) {
    setBusy(true);
    try {
      await action();
      toast({ title: done, variant: 'success' });
      setConfirming(false);
    } catch (error) {
      // A 404 or 409 means the job changed under the operator; the refresh below shows how.
      toast({
        title: t('queue-db.toast.failed'),
        description: error instanceof ApiError ? error.message : undefined,
        variant: 'destructive',
      });
    } finally {
      setBusy(false);
      startRefresh(() => router.refresh());
    }
  }

  const disabled = busy || refreshing;
  return (
    <>
      {status === 'failed' ? (
        <Button
          size="sm"
          variant="outline"
          disabled={disabled}
          aria-label={t('queue-db.row.retryLabel', label)}
          onClick={() =>
            run(() => queueApi.retryJob({ params: { id } }), t('queue-db.toast.retried'))
          }
        >
          {t('queue-db.row.retry')}
        </Button>
      ) : null}
      {status !== 'active' ? (
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled}
            aria-label={t('queue-db.row.deleteLabel', label)}
            onClick={() => setConfirming(true)}
          >
            {t('queue-db.row.delete')}
          </Button>
          <Dialog open={confirming} onOpenChange={setConfirming}>
            <DialogContent closeLabel={t('queue-db.detail.close')}>
              <DialogHeader>
                <DialogTitle>{t('queue-db.delete.title')}</DialogTitle>
                <DialogDescription>{t('queue-db.delete.description', label)}</DialogDescription>
              </DialogHeader>
              <DialogFooter>
                <Button variant="outline" onClick={() => setConfirming(false)}>
                  {t('queue-db.delete.cancel')}
                </Button>
                <Button
                  variant="destructive"
                  disabled={busy}
                  onClick={() =>
                    run(() => queueApi.deleteJob({ params: { id } }), t('queue-db.toast.deleted'))
                  }
                >
                  {t('queue-db.delete.confirm')}
                </Button>
              </DialogFooter>
            </DialogContent>
          </Dialog>
        </>
      ) : null}
    </>
  );
}
