import { ApiError, createServerClient } from '@morojs/client/http';
import { hasPermission } from '@morojs/stacks/web';
import { getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import {
  Alert,
  Badge,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  PageHeader,
  buttonVariants,
} from '@stack/ui';
import { contract } from '@modules/queue-db-contract';
import Link from 'next/link';
import { JOBS_PATH, JOB_STATUSES } from '../components/constants';
import { JobFilters } from '../components/job-filters';
import { JobsTable } from '../components/jobs-table';

type Search = Record<string, string | string[] | undefined>;

const first = (value: string | string[] | undefined): string | undefined =>
  (Array.isArray(value) ? value[0] : value)?.trim() || undefined;

function age(ms: number): string {
  // Plain units, so the card reads "12 s" at a glance without the sentence a relative time needs.
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.round(s / 60)} min`;
  if (s < 86_400) return `${Math.round(s / 3600)} h`;
  return `${Math.round(s / 86_400)} d`;
}

export default async function JobsPage({ searchParams }: { searchParams: Promise<Search> }) {
  const [t, session, search] = [await getT(), await getSession(), await searchParams];
  const header = (
    <PageHeader title={t('queue-db.page.title')} description={t('queue-db.page.description')} />
  );

  if (!hasPermission(session, 'jobs:read')) {
    return (
      <>
        {header}
        <Alert variant="warning" title={t('queue-db.denied.title')}>
          {t('queue-db.denied.description')}
        </Alert>
      </>
    );
  }

  const canManage = hasPermission(session, 'jobs:manage');
  const rawStatus = first(search.status);
  const status = JOB_STATUSES.find(s => s === rawStatus);
  const name = first(search.name)?.slice(0, 128);
  const filtered = status !== undefined || name !== undefined;

  const api = createServerClient({ 'queue-db': contract }, await serverClientOptions())['queue-db'];
  let data;
  try {
    data = await Promise.all([api.stats(), api.listJobs({ query: { status, name } })]);
  } catch (error) {
    // The session said yes but the api said no (the role changed since): show the same answer.
    if (error instanceof ApiError && error.status === 403) {
      return (
        <>
          {header}
          <Alert variant="warning" title={t('queue-db.denied.title')}>
            {t('queue-db.denied.description')}
          </Alert>
        </>
      );
    }
    throw error;
  }
  const [stats, page] = data;
  const signature = page.jobs.map(j => `${j.id}:${j.status}:${j.attempts}`).join(',');

  const cards: { key: string; label: string; value: string; hint?: string }[] = [
    ...(['pending', 'active', 'done', 'failed'] as const).map(k => ({
      key: k,
      label: t(`queue-db.stats.${k}`),
      value: String(stats.counts[k]),
    })),
    {
      key: 'oldest',
      label: t('queue-db.stats.oldest'),
      value: stats.oldestPendingAgeMs === null ? '-' : age(stats.oldestPendingAgeMs),
      hint: stats.oldestPendingAgeMs === null ? t('queue-db.stats.oldestNone') : undefined,
    },
  ];

  return (
    <>
      {header}
      <div className="grid gap-6">
        <section aria-label={t('queue-db.stats.label')}>
          <ul className="grid grid-cols-2 gap-3 md:grid-cols-5">
            {cards.map(card => (
              <li key={card.key}>
                <Card data-stat={card.key}>
                  <CardHeader className="p-4 pb-1">
                    <CardDescription>{card.label}</CardDescription>
                  </CardHeader>
                  <CardContent className="p-4 pt-0">
                    <p data-value className="text-2xl font-semibold tabular-nums">
                      {card.value}
                    </p>
                    {card.hint ? (
                      <p className="text-xs text-muted-foreground">{card.hint}</p>
                    ) : null}
                  </CardContent>
                </Card>
              </li>
            ))}
          </ul>
          {stats.failedByName.length > 0 ? (
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <span className="text-sm text-muted-foreground">{t('queue-db.stats.failedBy')}</span>
              {stats.failedByName.map(f => (
                <Link
                  key={f.name}
                  href={`${JOBS_PATH}?status=failed&name=${encodeURIComponent(f.name)}`}
                >
                  <Badge variant="destructive">
                    {f.name} ({f.count})
                  </Badge>
                </Link>
              ))}
            </div>
          ) : null}
        </section>

        <JobFilters status={status} name={name} />

        {page.jobs.length === 0 ? (
          <EmptyState
            icon="inbox"
            title={t(filtered ? 'queue-db.empty.filteredTitle' : 'queue-db.empty.title')}
            description={t(
              filtered ? 'queue-db.empty.filteredDescription' : 'queue-db.empty.description'
            )}
            action={
              filtered ? (
                <Link href={JOBS_PATH} className={buttonVariants({ variant: 'outline' })}>
                  {t('queue-db.filters.clear')}
                </Link>
              ) : undefined
            }
          />
        ) : (
          <JobsTable
            key={`${status ?? ''}|${name ?? ''}|${signature}`}
            initial={page.jobs}
            nextCursor={page.nextCursor}
            status={status}
            name={name}
            canManage={canManage}
          />
        )}
      </div>
    </>
  );
}
