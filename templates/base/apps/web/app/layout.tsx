import { getLocale, getT } from '@morojs/stacks/web/react';
import { Toaster } from '@stack/ui';
import type { Metadata, Viewport } from 'next';
import { cookies } from 'next/headers';
import type { ReactNode } from 'react';
import { projectMessages, shellOnly } from '../src/catalogs';
import { SCHEME_COOKIE, parseScheme } from '../src/color-scheme';
// Registers how the shell state is built (see the file); every render needs it, not only this one.
import '../src/request';
import { EMPTY_SESSION } from '../src/session';
import { AppShellProvider } from '../src/shell-provider';
import './globals.css';

export const metadata: Metadata = {
  title: { default: '{{name}}', template: '%s | {{name}}' },
};

export const viewport: Viewport = {
  colorScheme: 'light dark',
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  const [t, locale, scheme] = [
    await getT(),
    await getLocale(),
    parseScheme((await cookies()).get(SCHEME_COOKIE)?.value),
  ];
  return (
    // The chosen scheme comes from a cookie, so it is on the element in the first byte of the
    // page and nothing flashes. "system" sets nothing and the stylesheet follows the device.
    <html lang={locale} data-theme={scheme === 'system' ? undefined : scheme}>
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">
        {/* Only the shell's own text and no session: the error and not-found pages sit directly
            under this layout. Each route group renders a <ShellScope> with the real ones. */}
        <AppShellProvider
          session={EMPTY_SESSION}
          messages={shellOnly(projectMessages(locale))}
          locale={locale}
        >
          {children}
        </AppShellProvider>
        <Toaster closeLabel={t('shell.toast.dismiss')} regionLabel={t('shell.toast.region')} />
      </body>
    </html>
  );
}
