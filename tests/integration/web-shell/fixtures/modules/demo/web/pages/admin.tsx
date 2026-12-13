import { createServerClient } from '@morojs/client/http';
import { getT, serverClientOptions } from '@morojs/stacks/web/react';
import { Alert, PageHeader } from '@stack/ui';
import { contract } from '@modules/demo-contract';

export default async function AdminPage() {
  const t = await getT();
  const api = createServerClient({ demo: contract }, await serverClientOptions());
  const { secret } = await api.demo.getSecret();
  return (
    <>
      <PageHeader title={t('demo.admin.title')} description={t('demo.admin.body')} />
      <Alert title="secret">{secret}</Alert>
    </>
  );
}
