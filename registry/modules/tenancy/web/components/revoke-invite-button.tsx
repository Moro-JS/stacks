'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button, toast } from '@stack/ui';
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
    toast({ title: t('tenancy.invites.revoked', { email }), variant: 'success' });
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
