'use client';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

// Asks the server to render the page again, as a form does after saving.
export function RefreshButton() {
  const t = useT();
  const router = useRouter();
  const [count, setCount] = useState(0);
  const [, start] = useTransition();
  return (
    <div className="flex items-center gap-3">
      <Button
        variant="outline"
        onClick={() =>
          start(() => {
            setCount(c => c + 1);
            router.refresh();
          })
        }
      >
        {t('demo.tour.refresh')}
      </Button>
      <span className="text-sm text-muted-foreground">{t('demo.tour.refreshed', { count })}</span>
    </div>
  );
}
