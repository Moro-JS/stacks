import Link from 'next/link';
import { getSession, getT } from '@morojs/stacks/web/react';

// A server page that uses no realtime hook, so while it is shown the page holds no rooms.
export default async function QuietPage() {
  const [t, session] = [await getT(), await getSession()];
  return (
    <div>
      <h1 data-testid="quiet">{t('ticker.quiet')}</h1>
      <p data-testid="quiet-user">{session.user?.name}</p>
      <Link href="/ticker">{t('ticker.back')}</Link> <Link href="/">{t('ticker.home')}</Link>
    </div>
  );
}
