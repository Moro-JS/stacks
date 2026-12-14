import { createServerClient } from '@morojs/client/http';
import { hasPermission } from '@morojs/stacks/web';
import { getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { Card, CardContent, CardHeader, CardTitle } from '@stack/ui/components/card';
import { EmptyState } from '@stack/ui/components/empty-state';
import { Notice } from '@stack/ui/components/notice';
import { PageHeader } from '@stack/ui/components/page-header';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import { contract } from '@modules/tenancy-contract';
import { InviteForm } from '../components/invite-form';
import { RevokeInviteButton } from '../components/revoke-invite-button';

export default async function InvitesPage() {
  const t = await getT();
  const session = await getSession();
  if (!session.org) {
    return (
      <>
        <PageHeader title={t('tenancy.invites.title')} />
        <EmptyState
          icon="mail"
          title={t('tenancy.noOrg.title')}
          description={t('tenancy.noOrg.description')}
        />
      </>
    );
  }
  if (!hasPermission(session, 'org:invite')) {
    return (
      <>
        <PageHeader title={t('tenancy.invites.title')} />
        <Notice variant="warning" title={t('tenancy.invites.noAccess.title')}>
          {t('tenancy.invites.noAccess.description')}
        </Notice>
      </>
    );
  }
  // Always the organisation the request is for, never one named by the visitor.
  const orgId = session.org.id;
  const api = createServerClient({ tenancy: contract }, await serverClientOptions());
  const [org, invites] = await Promise.all([
    api.tenancy.getOrg({ params: { id: orgId } }),
    api.tenancy.listInvites({ params: { id: orgId } }),
  ]);
  return (
    <>
      <PageHeader
        title={t('tenancy.invites.title')}
        description={t('tenancy.invites.description', { name: org.name })}
      />
      <div className="grid gap-8">
        <Card>
          <CardHeader>
            <CardTitle>{t('tenancy.invites.new.title')}</CardTitle>
          </CardHeader>
          <CardContent>
            <InviteForm orgId={orgId} />
          </CardContent>
        </Card>

        {invites.length === 0 ? (
          <EmptyState
            icon="mail"
            title={t('tenancy.invites.empty.title')}
            description={t('tenancy.invites.empty.description')}
          />
        ) : (
          <Table aria-label={t('tenancy.invites.pending')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('tenancy.invites.email')}</TableHead>
                <TableHead>{t('tenancy.invites.role')}</TableHead>
                <TableHead>{t('tenancy.invites.expires')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('tenancy.invites.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {invites.map(invite => (
                <TableRow key={invite.id}>
                  <TableCell className="font-medium">{invite.email}</TableCell>
                  <TableCell>{t(`tenancy.role.${invite.role}`)}</TableCell>
                  {/* UTC date, so the server and the browser print the same text. */}
                  <TableCell className="text-muted-foreground">
                    {invite.expiresAt.slice(0, 10)}
                  </TableCell>
                  <TableCell className="text-right">
                    <RevokeInviteButton orgId={orgId} inviteId={invite.id} email={invite.email} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
    </>
  );
}
