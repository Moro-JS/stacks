'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button, EmptyState } from '@stack/ui';

// Inside the frame, so a page that fails leaves the navigation in place.
export default function AppError({ reset }: { error: Error & { digest?: string }; reset: () => void }) {
  const t = useT();
  return (
    <EmptyState
      icon="alert"
      title={t('shell.error.title')}
      description={t('shell.error.description')}
      action={<Button onClick={reset}>{t('shell.error.retry')}</Button>}
    />
  );
}
