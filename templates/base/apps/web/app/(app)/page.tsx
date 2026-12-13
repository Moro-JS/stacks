import { Slot, getSession, getShell, getT } from '@morojs/stacks/web/react';
import { EmptyState } from '@stack/ui/components/empty-state';
import { PageHeader } from '@stack/ui/components/page-header';

export default async function Dashboard() {
  const [t, session] = [await getT(), await getSession()];
  const cards = getShell().fills('dashboard.cards', session);
  const user = session.user;
  return (
    <>
      <PageHeader
        title={t('shell.dashboard.title')}
        description={
          user
            ? t('shell.dashboard.welcome', { name: user.name || user.email })
            : t('shell.dashboard.welcomeGuest')
        }
      />
      {cards.length > 0 ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          <Slot name="dashboard.cards" />
        </div>
      ) : (
        <EmptyState
          icon="dashboard"
          title={t('shell.dashboard.empty.title')}
          description={t('shell.dashboard.empty.description')}
        />
      )}
    </>
  );
}
