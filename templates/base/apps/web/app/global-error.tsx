'use client';
// Replaces the root layout when it fails, so there is no provider, no session and no server state
// here: the project's own catalog is read directly and the page brings its own <html>.
import { createT } from '@morojs/stacks/web';
import { Button } from '@stack/ui/components/button';
import { EmptyState } from '@stack/ui/components/empty-state';
import { projectMessages } from '../src/catalogs';
import './globals.css';

export default function GlobalError({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const lang = typeof document === 'undefined' ? 'en' : document.documentElement.lang || 'en';
  const t = createT(projectMessages(lang));
  return (
    <html lang={lang}>
      <body className="min-h-screen bg-background font-sans text-foreground antialiased">
        <main className="grid min-h-screen place-items-center p-4">
          <EmptyState
            icon="alert"
            className="w-full max-w-md"
            title={t('shell.error.title')}
            description={t('shell.error.description')}
            action={<Button onClick={reset}>{t('shell.error.retry')}</Button>}
          />
        </main>
      </body>
    </html>
  );
}
