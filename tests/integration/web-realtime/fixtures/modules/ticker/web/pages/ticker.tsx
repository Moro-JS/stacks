'use client';
import { useState } from 'react';
import Link from 'next/link';
import { useRealtime, useRealtimeStatus } from '@modules/realtime-web/hooks';
import { useSession, useT } from '@morojs/stacks/web/react';

interface Received {
  room: string;
  event: string;
  text: string;
}

export default function TickerPage() {
  const t = useT();
  const user = useSession().user;
  const status = useRealtimeStatus();
  const [received, setReceived] = useState<Received[]>([]);
  // A second listener on the same room shares the subscription; it still hears each event once.
  const [second, setSecond] = useState(0);
  const mine = `user:${user?.id}`;
  const add = (room: string) => (data: { text: string }) =>
    setReceived(list => [...list, { room, event: 'note', text: data.text }]);
  useRealtime<{ text: string }>(mine, 'note', add(mine));
  useRealtime<{ text: string }>(mine, 'note', () => setSecond(n => n + 1));
  useRealtime<{ text: string }>('ticker:all', 'note', add('ticker:all'));
  return (
    <div>
      <h1>{t('ticker.title')}</h1>
      <p>
        Status: <span data-testid="status">{status}</span>
      </p>
      <p>
        Second listener: <span data-testid="second">{second}</span>
      </p>
      <ul data-testid="events">
        {received.map((r, i) => (
          <li key={i} data-room={r.room}>
            {r.room} {r.event} {r.text}
          </li>
        ))}
      </ul>
      {received.length === 0 ? <p>{t('ticker.empty')}</p> : null}
      <Link href="/quiet">{t('ticker.link')}</Link> <Link href="/more">{t('ticker.moreLink')}</Link>
    </div>
  );
}
