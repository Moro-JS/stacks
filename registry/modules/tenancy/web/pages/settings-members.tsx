import { createServerClient } from '@morojs/client/http';
import { getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { EmptyState } from '@stack/ui/components/empty-state';
import { PageHeader } from '@stack/ui/components/page-header';
import { contract } from '@modules/tenancy-contract';
import { LeaveOrg } from '../components/leave-org';
import { MembersTable } from '../components/members-table';

export default async function MembersPage() {
  const t = await getT();
  const session = await getSession();
  if (!session.org || !session.user) {
    return (
      <>
        <PageHeader title={t('tenancy.members.title')} />
        <EmptyState
          icon="users"
          title={t('tenancy.noOrg.title')}
          description={t('tenancy.noOrg.description')}
        />
      </>
    );
  }
  // Always the organisation the request is for, never one named by the visitor.
  const orgId = session.org.id;
  const api = createServerClient({ tenancy: contract }, await serverClientOptions());
  const [org, members] = await Promise.all([
    api.tenancy.getOrg({ params: { id: orgId } }),
    api.tenancy.listMembers({ params: { id: orgId } }),
  ]);
  return (
    <>
      <PageHeader
        title={t('tenancy.members.title')}
        description={t('tenancy.members.description', { name: org.name })}
      />
      <div className="grid gap-8">
        {members.length === 0 ? (
          <EmptyState
            icon="users"
            title={t('tenancy.members.empty.title')}
            description={t('tenancy.members.empty.description')}
          />
        ) : (
          <MembersTable
            orgId={orgId}
            orgName={org.name}
            currentUserId={session.user.id}
            members={members}
          />
        )}
        <LeaveOrg
          orgId={orgId}
          orgName={org.name}
          userId={session.user.id}
          personal={org.personal}
        />
      </div>
    </>
  );
}
