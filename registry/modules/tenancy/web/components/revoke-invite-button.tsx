'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { toast } from '@stack/ui/lib/toast';
import { useRouter } from 'next/navigation';
import { useTenancyApi } from '../lib/use-api';
import { ConfirmDialog } from './confirm-dialog';

/** `orgId` is the organisation the request is for, passed down from the session. */
export function RevokeInviteButton({
  orgId,
  inviteId,
  email,
}: {
  orgId: string;
  inviteId: string;
  email: string;
}) {
  const t = useT();
  const api = useTenancyApi();
  const router = useRouter();

  async function revoke() {
    await api.revokeInvite({ params: { id: orgId, inviteId } });
    toast.success(t('tenancy.invites.revoked', { email }));
    router.refresh();
  }

  return (
    <ConfirmDialog
      trigger={
        <Button variant="ghost" size="sm" aria-label={t('tenancy.invites.revokeLabel', { email })}>
          {t('tenancy.invites.revoke')}
        </Button>
      }
      title={t('tenancy.invites.revokeTitle')}
      description={t('tenancy.invites.revokeDescription', { email })}
      confirmLabel={t('tenancy.invites.revokeConfirm')}
      onConfirm={revoke}
    />
  );
}
