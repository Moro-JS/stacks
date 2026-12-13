import { createServerClient } from '@morojs/client/http';
import { getT, serverClientOptions } from '@morojs/stacks/web/react';
import { PageHeader } from '@stack/ui/components/page-header';
import { contract } from '@modules/demo-contract';
import { PrivateTools } from '../components/private-tools';

// Calls an api route that needs a session, like the pages of a real module that load data.
export default async function PrivatePage() {
  const t = await getT();
  const api = createServerClient({ demo: contract }, await serverClientOptions());
  const { note } = await api.demo.getPrivate();
  return (
    <>
      <PageHeader title={t('demo.private.title')} description={t('demo.private.note', { note })} />
      <PrivateTools />
    </>
  );
}
