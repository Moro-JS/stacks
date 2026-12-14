import { createServerClient } from '@morojs/client/http';
import { getT, serverClientOptions } from '@morojs/stacks/web/react';
import { buttonVariants } from '@stack/ui/components/button';
import { EmptyState } from '@stack/ui/components/empty-state';
import { PageHeader } from '@stack/ui/components/page-header';
import { contract } from '@modules/tenancy-contract';
import Link from 'next/link';
import { InviteView } from '../components/invite-view';

export default async function AcceptInvitePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const t = await getT();
  const raw = (await searchParams).token;
  const token = (Array.isArray(raw) ? raw[0] : raw)?.trim() ?? '';
  let info = null;
  if (token !== '' && token.length <= 64) {
    const api = createServerClient({ tenancy: contract }, await serverClientOptions());
    info = await api.tenancy.lookupInvite({ query: { token } });
  }
  return (
    <>
      <PageHeader title={t('tenancy.accept.title')} />
      {info ? (
        <InviteView token={token} info={info} />
      ) : (
        // An unknown or missing token gets one answer, whatever the reason.
        <EmptyState
          icon="alert"
          title={t('tenancy.accept.notFound.title')}
          description={t('tenancy.accept.notFound.description')}
          action={
            <Link href="/orgs" className={buttonVariants({ variant: 'outline' })}>
              {t('tenancy.accept.back')}
            </Link>
          }
        />
      )}
    </>
  );
}
