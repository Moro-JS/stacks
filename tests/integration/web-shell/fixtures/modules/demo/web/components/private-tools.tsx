'use client';
import { ApiError, createClient } from '@morojs/client/http';
import { useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { contract } from '@modules/demo-contract';
import { useState } from 'react';

const api = createClient({ demo: contract }, { baseUrl: '/api' });

// A browser-side call decides for itself what a 401 means: here it shows the status.
export function PrivateTools() {
  const t = useT();
  const [result, setResult] = useState('');
  return (
    <div className="grid max-w-sm gap-3">
      <input
        data-testid="draft"
        aria-label={t('demo.private.input')}
        className="rounded-md border px-3 py-2 text-sm"
      />
      <Button
        variant="outline"
        onClick={async () => {
          try {
            await api.demo.getPrivate();
            setResult('ok');
          } catch (err) {
            setResult(
              err instanceof ApiError ? t('demo.private.failed', { status: err.status }) : 'other'
            );
          }
        }}
      >
        {t('demo.private.call')}
      </Button>
      <p data-testid="browser-call">{result}</p>
    </div>
  );
}
