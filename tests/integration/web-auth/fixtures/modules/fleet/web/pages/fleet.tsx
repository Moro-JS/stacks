import { PageHeader } from '@stack/ui/components/page-header';
import { getT } from '@morojs/stacks/web/react';

export default async function FleetPage() {
  const t = await getT();
  return <PageHeader title={t('fleet.title')} />;
}
