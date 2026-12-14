'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { EmptyState } from '@stack/ui/components/empty-state';

export default function ErrorPage({
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const t = useT();
  return (
    <main className="grid min-h-screen place-items-center p-4">
      <EmptyState
        icon="alert"
        className="w-full max-w-md"
        title={t('shell.error.title')}
        description={t('shell.error.description')}
        action={<Button onClick={reset}>{t('shell.error.retry')}</Button>}
      />
    </main>
  );
}
