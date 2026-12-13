import { getT } from '@morojs/stacks/web/react';
import { PageHeader } from '@stack/ui/components/page-header';

export default async function PlanPage() {
  const t = await getT();
  return <PageHeader title={t('demo.plan.title')} description={t('demo.plan.body')} />;
}
