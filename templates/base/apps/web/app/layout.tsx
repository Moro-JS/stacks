import { getLocale, getT } from '@morojs/stacks/web/react';
import { Toaster } from '@stack/ui/components/sonner';
import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { projectMessages, shellOnly } from '../src/catalogs';
import { ThemeProvider } from '../src/components/theme-provider';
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
  const [t, locale] = [await getT(), await getLocale()];
  return (
    // next-themes puts the chosen scheme on <html> as a class before first paint, so the server
    // markup differs from the client's on that one element (suppressHydrationWarning).
    <html lang={locale} suppressHydrationWarning>
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">
        <ThemeProvider>
          {/* Only the shell's own text and no session: the error and not-found pages sit directly
              under this layout. Each route group renders a <ShellScope> with the real ones. */}
          <AppShellProvider
            session={EMPTY_SESSION}
            messages={shellOnly(projectMessages(locale))}
            locale={locale}
          >
            {children}
          </AppShellProvider>
          <Toaster containerAriaLabel={t('shell.toast.region')} />
        </ThemeProvider>
      </body>
    </html>
  );
}
