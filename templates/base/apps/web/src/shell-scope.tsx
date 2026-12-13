import { getLocale, getSession } from '@morojs/stacks/web/react';
import type { ReactNode } from 'react';
import { requestMessages } from './i18n';
import { shell } from './shell';
import { AppShellProvider } from './shell-provider';

/**
 * Gives client components below it the session, the text and the locale (useSession(), useT(),
 * usePermission()). Every route group's layout renders one, and a layout is rendered again
 * whenever its segment is fetched or the page is refreshed, so what client components see is
 * never older than the chrome around them. The root layout cannot do this: it is not rendered
 * again when you navigate between groups.
 */
export async function ShellScope({ children }: { children: ReactNode }) {
  const [session, locale, messages] = [
    await getSession(),
    await getLocale(),
    await requestMessages(),
  ];
  return (
    <AppShellProvider
      session={session}
      messages={shell.visibleMessages(messages, session)}
      locale={locale}
    >
      {children}
    </AppShellProvider>
  );
}
