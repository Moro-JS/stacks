import { createServerClient } from '@morojs/client/http';
import { hasPermission } from '@morojs/stacks/web';
import { getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { Badge } from '@stack/ui/components/badge';
import { EmptyState } from '@stack/ui/components/empty-state';
import { Notice } from '@stack/ui/components/notice';
import { PageHeader } from '@stack/ui/components/page-header';
import { contract } from '@modules/tenancy-contract';
import { RenameOrgForm } from '../components/rename-org-form';

export default async function OrganisationSettingsPage() {
  const t = await getT();
  const session = await getSession();
  if (!session.org) {
    return (
      <>
        <PageHeader title={t('tenancy.organisation.title')} />
        <EmptyState
          icon="building"
          title={t('tenancy.noOrg.title')}
          description={t('tenancy.noOrg.description')}
        />
      </>
    );
  }
  if (!hasPermission(session, 'org:manage')) {
    return (
      <>
        <PageHeader title={t('tenancy.organisation.title')} />
        <Notice variant="warning" title={t('tenancy.organisation.noAccess.title')}>
          {t('tenancy.organisation.noAccess.description')}
        </Notice>
      </>
    );
  }
  // Always the organisation the request is for, never one named by the visitor.
  const api = createServerClient({ tenancy: contract }, await serverClientOptions());
  const org = await api.tenancy.getOrg({ params: { id: session.org.id } });
  return (
    <>
      <PageHeader
        title={t('tenancy.organisation.title')}
        description={t('tenancy.organisation.description', { name: org.name })}
        actions={org.personal ? <Badge variant="secondary">{t('tenancy.personal')}</Badge> : null}
      />
      <RenameOrgForm orgId={org.id} name={org.name} />
      <p className="mt-6 text-sm text-muted-foreground">
        {t('tenancy.organisation.slug')}: <code>{org.slug}</code>
      </p>
    </>
  );
}
