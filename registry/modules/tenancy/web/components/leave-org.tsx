'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@stack/ui/components/card';
import { toast } from '@stack/ui/lib/toast';
import { useRouter } from 'next/navigation';
import { clearOrg } from '../lib/org-cookie';
import { useTenancyApi } from '../lib/use-api';
import { ConfirmDialog } from './confirm-dialog';

/** Removes the caller's own membership of the current organisation. */
export function LeaveOrg({
  orgId,
  orgName,
  userId,
  personal,
}: {
  orgId: string;
  orgName: string;
  userId: string;
  personal: boolean;
}) {
  const t = useT();
  const api = useTenancyApi();
  const router = useRouter();

  async function leave() {
    await api.removeMember({ params: { id: orgId, userId } });
    // The cookie would name an organisation the caller is no longer in; the api would ignore it,
    // but there is no reason to keep sending it.
    clearOrg();
    toast.success(t('tenancy.members.leave.done', { org: orgName }));
    router.replace('/orgs');
    router.refresh();
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t('tenancy.members.leave.title')}</CardTitle>
        <CardDescription>
          {personal
            ? t('tenancy.members.leave.personal')
            : t('tenancy.members.leave.description', { org: orgName })}
        </CardDescription>
      </CardHeader>
      {personal ? null : (
        <CardContent>
          <ConfirmDialog
            trigger={<Button variant="outline">{t('tenancy.members.leave.button')}</Button>}
            title={t('tenancy.members.leave.confirmTitle', { org: orgName })}
            description={t('tenancy.members.leave.description', { org: orgName })}
            confirmLabel={t('tenancy.members.leave.confirm')}
            onConfirm={leave}
          />
        </CardContent>
      )}
    </Card>
  );
}
