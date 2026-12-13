'use client';
import { useLocale } from '@morojs/stacks/web/react';
import { useEffect, useState } from 'react';

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400],
  ['hour', 3_600],
  ['minute', 60],
  ['second', 1],
];

/** "5 minutes ago", "in 2 hours": the coarsest unit that is at least one. */
export function formatRelative(iso: string, now: number, locale: string): string {
  const seconds = Math.round((new Date(iso).getTime() - now) / 1000);
  const [unit, size] = UNITS.find(([, s]) => Math.abs(seconds) >= s) ?? UNITS[UNITS.length - 1]!;
  return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(
    Math.trunc(seconds / size),
    unit
  );
}

/**
 * The server and the browser read the clock a moment apart, so the first text they render can
 * differ; React is told that is expected, and the browser's own reading takes over from there.
 */
export function RelativeTime({ iso }: { iso: string }) {
  const locale = useLocale();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <time dateTime={iso} title={iso} suppressHydrationWarning>
      {formatRelative(iso, now, locale)}
    </time>
  );
}
