'use client';
import { Button } from '@stack/ui/components/button';
import { useRouter } from 'next/navigation';
import { useTransition, type ReactNode } from 'react';

/** Asks the server to render the page again, for example once the api is back. */
export function RetryButton({ children }: { children: ReactNode }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button variant="outline" disabled={pending} onClick={() => start(() => router.refresh())}>
      {children}
    </Button>
  );
}
