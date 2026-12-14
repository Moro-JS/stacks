'use client';
import { useT } from '@morojs/stacks/web/react';
import { StatusBadge } from '@stack/ui/components/status-badge';
import { Button } from '@stack/ui/components/button';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import { useState } from 'react';
import { queueApi, type Job } from './client';
import { JobActions } from './job-actions';
import { JobDetailDialog } from './job-detail-dialog';
import { RelativeTime } from './relative-time';
import { statusTone } from './status';

function Row({ job, canManage }: { job: Job; canManage: boolean }) {
  const t = useT();
  const [open, setOpen] = useState(false);
  const label = { name: job.name, id: job.id.slice(0, 8) };
  return (
    <TableRow>
      <TableCell className="max-w-md">
        <div className="font-medium">{job.name}</div>
        <div className="text-xs text-muted-foreground">{job.id.slice(0, 8)}</div>
        <div className="mt-1 truncate font-mono text-xs text-muted-foreground">
          {job.payloadPreview}
        </div>
        {job.status === 'failed' && job.lastError ? (
          <div className="mt-1 truncate text-xs text-destructive">{job.lastError}</div>
        ) : null}
      </TableCell>
      <TableCell>
        <StatusBadge tone={statusTone(job.status)}>
          {t(`queue-db.status.${job.status}`)}
        </StatusBadge>
      </TableCell>
      <TableCell className="whitespace-nowrap">
        {job.attempts} / {job.maxAttempts}
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <RelativeTime iso={job.createdAt} />
      </TableCell>
      <TableCell className="whitespace-nowrap">
        <RelativeTime iso={job.runAt} />
      </TableCell>
      <TableCell>
        <div className="flex items-center justify-end gap-1">
          <Button
            size="sm"
            variant="ghost"
            aria-label={t('queue-db.row.detailsLabel', label)}
            onClick={() => setOpen(true)}
          >
            {t('queue-db.row.details')}
          </Button>
          {canManage ? <JobActions id={job.id} name={job.name} status={job.status} /> : null}
          <JobDetailDialog id={job.id} name={job.name} open={open} onOpenChange={setOpen} />
        </div>
      </TableCell>
    </TableRow>
  );
}

/**
 * The first page arrives from the server; "load more" asks the api for the next one. The page
 * gives this a new `key` whenever its server data changes, so a refresh starts the list afresh.
 */
export function JobsTable({
  initial,
  nextCursor,
  status,
  name,
  canManage,
}: {
  initial: Job[];
  nextCursor: string | null;
  status?: Job['status'];
  name?: string;
  canManage: boolean;
}) {
  const t = useT();
  const [jobs, setJobs] = useState(initial);
  const [cursor, setCursor] = useState(nextCursor);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  async function more() {
    if (!cursor) return;
    setLoading(true);
    setError(false);
    try {
      const page = await queueApi.listJobs({ query: { status, name, cursor } });
      // A job the first page already showed is never listed twice.
      setJobs(current => {
        const seen = new Set(current.map(j => j.id));
        return [...current, ...page.jobs.filter(j => !seen.has(j.id))];
      });
      setCursor(page.nextCursor);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="grid gap-4">
      <Table>
        <TableCaption className="sr-only">{t('queue-db.table.caption')}</TableCaption>
        <TableHeader>
          <TableRow>
            <TableHead>{t('queue-db.table.job')}</TableHead>
            <TableHead>{t('queue-db.table.status')}</TableHead>
            <TableHead>{t('queue-db.table.attempts')}</TableHead>
            <TableHead>{t('queue-db.table.created')}</TableHead>
            <TableHead>{t('queue-db.table.runAt')}</TableHead>
            <TableHead className="text-right">{t('queue-db.table.actions')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {jobs.map(job => (
            <Row key={job.id} job={job} canManage={canManage} />
          ))}
        </TableBody>
      </Table>
      <div className="flex flex-col items-center gap-2">
        {error ? (
          <p role="alert" className="text-sm text-destructive">
            {t('queue-db.more.error')}
          </p>
        ) : null}
        {cursor ? (
          <Button variant="outline" onClick={more} disabled={loading}>
            {loading ? t('queue-db.more.loading') : t('queue-db.more.load')}
          </Button>
        ) : (
          <p className="text-sm text-muted-foreground">{t('queue-db.more.end')}</p>
        )}
      </div>
    </div>
  );
}
