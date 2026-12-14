import { createServerClient } from '@morojs/client/http';
import { getT, serverClientOptions } from '@morojs/stacks/web/react';
import { Notice } from '@stack/ui/components/notice';
import { PageHeader } from '@stack/ui/components/page-header';
import { contract } from '@modules/demo-contract';

export default async function AdminPage() {
  const t = await getT();
  const api = createServerClient({ demo: contract }, await serverClientOptions());
  const { secret } = await api.demo.getSecret();
  return (
    <>
      <PageHeader title={t('demo.admin.title')} description={t('demo.admin.body')} />
      <Notice title="secret">{secret}</Notice>
    </>
  );
}
