import { getT } from '@morojs/stacks/web/react';
import { Skeleton } from '@stack/ui/components/skeleton';

export default async function Loading() {
  const t = await getT();
  return (
    <div role="status" aria-busy="true" className="grid gap-4">
      <span className="sr-only">{t('shell.loading')}</span>
      <Skeleton className="h-8 w-48" />
      <Skeleton className="h-4 w-80 max-w-full" />
      <div className="mt-4 grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </div>
    </div>
  );
}
