import { Slot, getT } from '@morojs/stacks/web/react';
import { Card, CardContent } from '@stack/ui/components/card';
import { Notice } from '@stack/ui/components/notice';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { FrameRefresh } from '../../src/components/frame-refresh';
import { MobileNav } from '../../src/components/mobile-nav';
import { RetryButton } from '../../src/components/retry-button';
import { SettingsChrome } from '../../src/components/settings-chrome';
import { SettingsList } from '../../src/components/settings-list';
import { Sidebar } from '../../src/components/sidebar';
import { UserMenu } from '../../src/components/user-menu';
import { requestPath } from '../../src/request';
import { loadSession } from '../../src/session';
import { shell } from '../../src/shell';
import { ShellScope } from '../../src/shell-scope';

export default async function AppLayout({ children }: { children: ReactNode }) {
  const t = await getT();
  const result = await loadSession();

  if (!result.ok) {
    return (
      <main className="grid min-h-screen place-items-center p-4">
        <Card className="w-full max-w-md">
          <CardContent className="grid gap-4">
            <Notice variant="destructive" title={t('shell.api.title')}>
              {t('shell.api.description')}
            </Notice>
            <div>
              <RetryButton>{t('shell.error.retry')}</RetryButton>
            </div>
          </CardContent>
        </Card>
      </main>
    );
  }

  // With no identity module installed there is nowhere to send a visitor, so the shell renders
  // without a user. The api enforces access either way; this only decides what is shown.
  const signIn = shell.signInPath();
  if (!result.session.user && signIn) {
    redirect(`${signIn}?next=${encodeURIComponent(await requestPath())}`);
  }

  return (
    <ShellScope>
      <FrameRefresh />
      <div className="flex min-h-screen">
        <a
          href="#main"
          className="sr-only rounded-md bg-background px-3 py-2 text-sm focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-[60]"
        >
          {t('shell.skip')}
        </a>
        <aside className="sticky top-0 hidden h-screen w-64 shrink-0 border-r bg-sidebar md:block">
          <Sidebar />
        </aside>
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="sticky top-0 z-30 flex h-14 items-center gap-2 border-b bg-background/85 px-3 backdrop-blur md:px-6">
            <MobileNav
              openLabel={t('shell.nav.open')}
              closeLabel={t('shell.nav.close')}
              title={t('shell.nav.label')}
            >
              <Sidebar />
            </MobileNav>
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <Slot name="shell.header" />
            </div>
            <UserMenu />
          </header>
          <main id="main" tabIndex={-1} className="flex-1 px-4 py-6 outline-none md:px-8 md:py-8">
            <div className="mx-auto w-full max-w-5xl">
              <SettingsChrome list={<SettingsList />}>{children}</SettingsChrome>
            </div>
          </main>
        </div>
      </div>
    </ShellScope>
  );
}
