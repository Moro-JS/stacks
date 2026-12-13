'use client';
import { useT } from '@morojs/stacks/web/react';
import {
  Alert,
  Badge,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Skeleton,
  Button,
  DialogClose,
} from '@stack/ui';
import { useEffect, useState, type ReactNode } from 'react';
import { queueApi, type JobDetail } from './client';
import { RelativeTime } from './relative-time';
import { statusVariant } from './status';

function format(payload: unknown): string {
  try {
    return JSON.stringify(payload, null, 2) ?? '';
  } catch {
    return String(payload);
  }
}

/** Loads the whole job when opened, because the list only carries a cut-down copy of it. */
export function JobDetailDialog({
  id,
  name,
  open,
  onOpenChange,
}: {
  id: string;
  name: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useT();
  const [job, setJob] = useState<JobDetail | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setJob(null);
    setFailed(false);
    queueApi.getJob({ params: { id } }).then(
      found => current && setJob(found),
      () => current && setFailed(true)
    );
    return () => {
      current = false;
    };
  }, [open, id]);

  const field = (label: string, value: ReactNode) => (
    <div className="grid gap-0.5">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="break-all text-sm">{value}</dd>
    </div>
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[85vh] max-w-2xl overflow-y-auto"
        closeLabel={t('queue-db.detail.close')}
      >
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
          <DialogDescription>{t('queue-db.detail.description')}</DialogDescription>
        </DialogHeader>
        {failed ? <Alert variant="destructive">{t('queue-db.detail.error')}</Alert> : null}
        {!job && !failed ? (
          <div className="grid gap-2" role="status" aria-label={t('queue-db.detail.loading')}>
            <Skeleton className="h-4 w-1/2" />
            <Skeleton className="h-24 w-full" />
          </div>
        ) : null}
        {job ? (
          <div className="grid gap-5">
            <dl className="grid grid-cols-2 gap-4">
              {field(t('queue-db.detail.id'), <code className="text-xs">{job.id}</code>)}
              {field(
                t('queue-db.detail.status'),
                <Badge variant={statusVariant(job.status)}>
                  {t(`queue-db.status.${job.status}`)}
                </Badge>
              )}
              {field(t('queue-db.detail.attempts'), `${job.attempts} / ${job.maxAttempts}`)}
              {field(t('queue-db.detail.runAt'), <RelativeTime iso={job.runAt} />)}
              {field(t('queue-db.detail.created'), <RelativeTime iso={job.createdAt} />)}
              {job.finishedAt
                ? field(t('queue-db.detail.finished'), <RelativeTime iso={job.finishedAt} />)
                : null}
              {job.lockedBy ? field(t('queue-db.detail.lockedBy'), job.lockedBy) : null}
              {job.dedupeKey
                ? field(
                    t('queue-db.detail.dedupeKey'),
                    <code className="text-xs">{job.dedupeKey}</code>
                  )
                : null}
            </dl>
            {job.lastError ? (
              <section aria-labelledby={`err-${job.id}`} className="grid gap-1.5">
                <h3 id={`err-${job.id}`} className="text-sm font-medium">
                  {t('queue-db.detail.error.title')}
                </h3>
                <pre
                  tabIndex={0}
                  className="max-h-64 select-text overflow-auto whitespace-pre-wrap break-words rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs"
                >
                  {job.lastError}
                </pre>
              </section>
            ) : null}
            <section aria-labelledby={`payload-${job.id}`} className="grid gap-1.5">
              <h3 id={`payload-${job.id}`} className="text-sm font-medium">
                {t('queue-db.detail.payload')}
              </h3>
              <pre
                tabIndex={0}
                className="max-h-72 select-text overflow-auto rounded-md border bg-muted/50 p-3 text-xs"
              >
                {format(job.payload)}
              </pre>
            </section>
          </div>
        ) : null}
        <DialogFooter>
          <DialogClose asChild>
            <Button variant="outline">{t('queue-db.detail.close')}</Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
