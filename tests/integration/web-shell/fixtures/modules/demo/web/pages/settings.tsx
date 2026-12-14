import { getT } from '@morojs/stacks/web/react';
import { PageHeader } from '@stack/ui/components/page-header';
import { PrefsForm } from '../components/prefs-form';

export default async function DemoSettingsPage() {
  const t = await getT();
  return (
    <>
      <PageHeader title={t('demo.settings.title')} />
      <PrefsForm />
    </>
  );
}
