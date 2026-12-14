import { createServerClient } from '@morojs/client/http';
import { getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { Badge } from '@stack/ui/components/badge';
import { StatusBadge } from '@stack/ui/components/status-badge';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@stack/ui/components/card';
import { EmptyState } from '@stack/ui/components/empty-state';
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
import { CreateOrgForm } from '../components/create-org-form';
import { SwitchOrgButton } from '../components/switch-org-button';

export default async function OrgsPage() {
  const t = await getT();
  const session = await getSession();
  const api = createServerClient({ tenancy: contract }, await serverClientOptions());
  const orgs = await api.tenancy.listOrgs();

  return (
    <>
      <PageHeader title={t('tenancy.orgs.title')} description={t('tenancy.orgs.description')} />
      <div className="grid gap-8">
        {orgs.length === 0 ? (
          <EmptyState
            icon="building"
            title={t('tenancy.orgs.empty.title')}
            description={t('tenancy.orgs.empty.description')}
          />
        ) : (
          <Table aria-label={t('tenancy.orgs.list')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('tenancy.orgs.name')}</TableHead>
                <TableHead>{t('tenancy.orgs.role')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('tenancy.orgs.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {orgs.map(org => {
                const current = org.id === session.org?.id;
                return (
                  <TableRow key={org.id}>
                    <TableCell>
                      <span className="font-medium">{org.name}</span>
                      {org.personal ? (
                        <Badge variant="secondary" className="ml-2">
                          {t('tenancy.personal')}
                        </Badge>
                      ) : null}
                    </TableCell>
                    <TableCell>{t(`tenancy.role.${org.role}`)}</TableCell>
                    <TableCell className="text-right">
                      {current ? (
                        <StatusBadge tone="success">{t('tenancy.current')}</StatusBadge>
                      ) : (
                        <SwitchOrgButton id={org.id} name={org.name} />
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}

        <Card>
          <CardHeader>
            <CardTitle>{t('tenancy.orgs.create.title')}</CardTitle>
            <CardDescription>{t('tenancy.orgs.create.description')}</CardDescription>
          </CardHeader>
          <CardContent>
            <CreateOrgForm />
          </CardContent>
        </Card>
      </div>
    </>
  );
}
