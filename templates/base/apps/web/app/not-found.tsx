import { getT } from '@morojs/stacks/web/react';
import { buttonVariants } from '@stack/ui/components/button';
import { EmptyState } from '@stack/ui/components/empty-state';
import Link from 'next/link';

export default async function NotFound() {
  const t = await getT();
  return (
    <main className="grid min-h-screen place-items-center p-4">
      <EmptyState
        icon="search"
        className="w-full max-w-md"
        title={t('shell.notFound.title')}
        description={t('shell.notFound.description')}
        action={
          <Link href="/" className={buttonVariants({ variant: 'outline' })}>
            {t('shell.notFound.home')}
          </Link>
        }
      />
    </main>
  );
}
