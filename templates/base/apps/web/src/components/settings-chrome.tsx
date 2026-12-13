'use client';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

/**
 * Wraps pages under /settings with the side list. Every module's settings page is a page of its
 * own, in a folder `gen` owns, so a layout file cannot reach them; this decides from the address
 * instead, and keeps working across client-side navigation.
 */
export function SettingsChrome({ list, children }: { list: ReactNode; children: ReactNode }) {
  const pathname = usePathname();
  if (pathname !== '/settings' && !pathname.startsWith('/settings/')) return children;
  return (
    <div className="grid gap-6 md:grid-cols-[14rem_minmax(0,1fr)] md:gap-10">
      <div className="md:sticky md:top-20 md:self-start">{list}</div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
