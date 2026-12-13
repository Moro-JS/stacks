'use client';
import Link from 'next/link';
import { useState } from 'react';
import { useRealtime, useRealtimeStatus } from '@modules/realtime-web/hooks';
import { useSession, useT } from '@morojs/stacks/web/react';

// A second page that uses the hook, to show the socket outlives a move between two such pages.
export default function MorePage() {
  const t = useT();
  const user = useSession().user;
  const status = useRealtimeStatus();
  const [count, setCount] = useState(0);
  useRealtime<{ text: string }>(`user:${user?.id}`, 'note', () => setCount(n => n + 1));
  return (
    <div>
      <h1 data-testid="more">{t('ticker.more')}</h1>
      <p>
        Status: <span data-testid="status">{status}</span>
      </p>
      <p data-testid="more-count">{count}</p>
      <Link href="/ticker">{t('ticker.back')}</Link> <Link href="/quiet">{t('ticker.link')}</Link>
    </div>
  );
}
