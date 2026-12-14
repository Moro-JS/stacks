'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button, buttonVariants } from '@stack/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@stack/ui/components/card';
import { EmptyState } from '@stack/ui/components/empty-state';
import { Notice } from '@stack/ui/components/notice';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { errorKey } from '../lib/errors';
import { chooseOrg } from '../lib/org-cookie';
import { useTenancyApi } from '../lib/use-api';

export interface InviteInfo {
  state: 'pending' | 'expired' | 'revoked' | 'accepted';
  orgName: string;
  role: 'owner' | 'admin' | 'member';
}

/**
 * Every state of an invitation link in one component, so the success message survives the page
 * refresh that follows accepting (after which the server reports the invite as accepted).
 */
export function InviteView({ token, info }: { token: string; info: InviteInfo }) {
  const t = useT();
  const api = useTenancyApi();
  const router = useRouter();
  const [joined, setJoined] = useState<{ orgName: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshing, startRefresh] = useTransition();
  const values = { org: info.orgName, role: t(`tenancy.role.${info.role}`) };

  async function accept() {
    setSaving(true);
    setError(null);
    try {
      const org = await api.acceptInvite({ body: { token } });
      chooseOrg(org.id);
      setJoined({ orgName: org.name });
      startRefresh(() => router.refresh());
    } catch (err) {
      setError(errorKey(err));
    } finally {
      setSaving(false);
    }
  }

  if (joined) {
    return (
      <EmptyState
        icon="check"
        title={t('tenancy.accept.done.title', { org: joined.orgName })}
        description={t('tenancy.accept.done.description', values)}
        action={
          <Link href="/settings/members" className={buttonVariants()}>
            {t('tenancy.accept.open')}
          </Link>
        }
      />
    );
  }

  if (info.state !== 'pending') {
    return (
      <EmptyState
        icon="alert"
        title={t(`tenancy.accept.${info.state}.title`)}
        description={t(`tenancy.accept.${info.state}.description`, values)}
        action={
          <Link href="/orgs" className={buttonVariants({ variant: 'outline' })}>
            {t('tenancy.accept.back')}
          </Link>
        }
      />
    );
  }

  return (
    <Card className="max-w-lg">
      <CardHeader>
        <CardTitle>{t('tenancy.accept.invited', values)}</CardTitle>
      </CardHeader>
      <CardContent className="grid gap-4">
        {error ? <Notice variant="destructive">{t(error)}</Notice> : null}
        <div>
          <Button onClick={accept} disabled={saving || refreshing}>
            {saving || refreshing ? t('tenancy.accept.pending') : t('tenancy.accept.button')}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
