import { createServerClient } from '@morojs/client/http';
import { hasPermission } from '@morojs/stacks/web';
import { getSession, getT, serverClientOptions } from '@morojs/stacks/web/react';
import { PageHeader } from '@stack/ui/components/page-header';
import { contract } from '@modules/uploads-contract';
import { FilesView } from '../components/files-view';

export default async function FilesPage() {
  const [t, session] = [await getT(), await getSession()];
  const api = createServerClient({ uploads: contract }, await serverClientOptions());
  const [limits, initial] = await Promise.all([
    api.uploads.limits(),
    api.uploads.list({ query: { limit: 25 } }),
  ]);
  // Presentation only: the api refuses a write or a delete from a caller without the permission.
  const canWrite = hasPermission(session, 'file:write');
  const canDelete = hasPermission(session, 'file:delete');

  return (
    <>
      <PageHeader title={t('uploads.page.title')} description={t('uploads.page.description')} />
      <FilesView initial={initial} limits={limits} canWrite={canWrite} canDelete={canDelete} />
    </>
  );
}
