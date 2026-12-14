import { ApiError, createServerClient } from '@morojs/client/http';
import { getT, serverClientOptions } from '@morojs/stacks/web/react';
import { Badge } from '@stack/ui/components/badge';
import { buttonVariants } from '@stack/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@stack/ui/components/card';
import { EmptyState } from '@stack/ui/components/empty-state';
import { Notice } from '@stack/ui/components/notice';
import { PageHeader } from '@stack/ui/components/page-header';
import { StatusBadge, type StatusTone } from '@stack/ui/components/status-badge';
import { buildReference, contract, type OperationView } from '@modules/api-docs-contract';
import { SchemaTable } from '../components/schema-table';

const DOCUMENT_URL = '/api/api-docs/openapi.json';

const METHOD_TONE: Record<string, StatusTone> = {
  GET: 'info',
  POST: 'success',
  PUT: 'warning',
  PATCH: 'warning',
  DELETE: 'destructive',
};

const anchor = (id: string) => `module-${id.replace(/[^A-Za-z0-9_-]+/g, '-')}`;

export default async function ApiDocsPage() {
  const t = await getT();
  const api = createServerClient({ 'api-docs': contract }, await serverClientOptions())['api-docs'];

  let document;
  try {
    document = await api.getDocument();
  } catch (error) {
    // A 401 never gets here: the shell turns it into the sign-in redirect.
    if (error instanceof ApiError && error.status === 403) {
      return (
        <>
          <PageHeader title={t('api-docs.nav.title')} />
          <Notice variant="warning" title={t('api-docs.denied.title')}>
            {t('api-docs.denied.description')}
          </Notice>
        </>
      );
    }
    throw error;
  }

  const reference = buildReference(document);

  return (
    <>
      <PageHeader
        title={reference.title}
        description={reference.description ?? t('api-docs.page.description')}
        actions={
          <a className={buttonVariants({ variant: 'outline' })} href={DOCUMENT_URL}>
            {t('api-docs.page.json')}
          </a>
        }
      />

      {reference.modules.length === 0 ? (
        <EmptyState
          icon="file"
          title={t('api-docs.page.empty.title')}
          description={t('api-docs.page.empty.description')}
        />
      ) : (
        <div className="grid gap-8 lg:grid-cols-[14rem_minmax(0,1fr)]">
          <nav aria-label={t('api-docs.page.modules')} className="lg:sticky lg:top-4 lg:self-start">
            <p className="mb-2 text-sm text-muted-foreground">
              {t('api-docs.page.routes', {
                count: reference.operationCount,
                modules: reference.modules.length,
              })}
            </p>
            {reference.version ? (
              <p className="mb-2 text-sm text-muted-foreground">
                {t('api-docs.page.version', { version: reference.version })}
              </p>
            ) : null}
            {reference.servers.length > 0 ? (
              <p className="mb-4 text-sm text-muted-foreground">
                {t('api-docs.page.servers')}
                {reference.servers.map(server => (
                  <code key={server.url} className="block font-mono text-xs break-all">
                    {server.url}
                  </code>
                ))}
              </p>
            ) : null}
            <ul className="grid gap-1 text-sm">
              {reference.modules.map(mod => (
                <li key={mod.id}>
                  <a className="underline-offset-4 hover:underline" href={`#${anchor(mod.id)}`}>
                    {mod.title}
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <div className="grid gap-10">
            {reference.modules.map(mod => (
              <section key={mod.id} id={anchor(mod.id)} aria-labelledby={`${anchor(mod.id)}-title`}>
                <h2
                  id={`${anchor(mod.id)}-title`}
                  className="mb-4 font-heading text-xl font-semibold tracking-tight"
                >
                  {mod.title}
                </h2>
                <div className="grid gap-4">
                  {mod.operations.map(operation => (
                    <Operation key={operation.id} operation={operation} t={t} />
                  ))}
                </div>
              </section>
            ))}
          </div>
        </div>
      )}
    </>
  );
}

function Operation({
  operation,
  t,
}: {
  operation: OperationView;
  t: Awaited<ReturnType<typeof getT>>;
}) {
  const { parameters, body, response } = operation;
  return (
    <Card id={operation.id}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={METHOD_TONE[operation.method] ?? 'neutral'}>
            {operation.method}
          </StatusBadge>
          <code className="font-mono text-sm break-all">{operation.path}</code>
        </div>
        <CardTitle className="text-base">{operation.summary || operation.id}</CardTitle>
        <CardDescription className="flex flex-wrap items-center gap-2">
          <Badge variant={operation.auth === 'public' ? 'outline' : 'secondary'}>
            {t(`api-docs.auth.${operation.auth}`)}
          </Badge>
          {operation.permission ? (
            <Badge variant="secondary">
              {t('api-docs.permission', { permission: operation.permission })}
            </Badge>
          ) : null}
          <code className="font-mono text-xs">{operation.id}</code>
        </CardDescription>
      </CardHeader>
      <CardContent className="grid gap-6">
        {parameters.length > 0 ? (
          <div>
            <h3 className="mb-2 text-sm font-medium">{t('api-docs.section.parameters')}</h3>
            <SchemaTable label={t('api-docs.section.parameters')} rows={parameters} withLocation />
          </div>
        ) : null}
        {body ? (
          <div>
            <h3 className="mb-2 text-sm font-medium">{t('api-docs.section.body')}</h3>
            <SchemaTable label={t('api-docs.section.body')} rows={body} />
          </div>
        ) : null}
        <div>
          <h3 className="mb-2 text-sm font-medium">{t('api-docs.section.response')}</h3>
          {response ? (
            <>
              <p className="mb-2 text-xs text-muted-foreground">
                {t('api-docs.response.envelope')}
              </p>
              <SchemaTable label={t('api-docs.section.response')} rows={response} />
            </>
          ) : (
            <p className="text-sm text-muted-foreground">{t('api-docs.response.undescribed')}</p>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
