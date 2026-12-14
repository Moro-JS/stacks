import { getSession, getShell, getT } from '@morojs/stacks/web/react';
import { Card, CardDescription, CardHeader, CardTitle } from '@stack/ui/components/card';
import { EmptyState } from '@stack/ui/components/empty-state';
import { PageHeader } from '@stack/ui/components/page-header';
import Link from 'next/link';

export default async function SettingsHome() {
  const [t, session] = [await getT(), await getSession()];
  const groups = getShell().settings(session);
  const panels = [...groups.user, ...groups.org];
  return (
    <>
      <PageHeader title={t('shell.settings.title')} description={t('shell.settings.description')} />
      {panels.length === 0 ? (
        <EmptyState
          icon="settings"
          title={t('shell.settings.empty.title')}
          description={t('shell.settings.empty.description')}
        />
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {panels.map(panel => (
            <li key={`${panel.module}/${panel.id}`}>
              <Link href={panel.href} className="block rounded-xl">
                <Card className="transition-colors hover:bg-accent/50">
                  <CardHeader>
                    <CardTitle>{t(panel.label)}</CardTitle>
                    <CardDescription>
                      {panel.scope === 'org'
                        ? t('shell.settings.organisation')
                        : t('shell.settings.personal')}
                    </CardDescription>
                  </CardHeader>
                </Card>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
