'use client';
import { useT } from '@morojs/stacks/web/react';
import { buttonVariants } from '@stack/ui/components/button';
import { Notice } from '@stack/ui/components/notice';
import { PageLink } from './page-link';
import { useEffect, useRef, useState } from 'react';
import { failureKey, verifyEmail } from '../lib/client';

type State = { kind: 'working' } | { kind: 'verified' } | { kind: 'failed'; key: string };

/** Finishes the link from the verification email and says how it went. */
export function VerifyEmailStatus({ token }: { token: string | undefined }) {
  const t = useT();
  const [state, setState] = useState<State>(
    token ? { kind: 'working' } : { kind: 'failed', key: 'auth.verify.missing' }
  );
  const started = useRef(false);

  useEffect(() => {
    if (!token || started.current) return;
    started.current = true;
    void verifyEmail(token).then(result => {
      setState(
        result.ok
          ? { kind: 'verified' }
          : {
              kind: 'failed',
              key:
                result.failure.status === 0 || result.failure.status >= 429
                  ? failureKey(result.failure)
                  : 'auth.verify.failed',
            }
      );
    });
  }, [token]);

  return (
    <div className="grid gap-4">
      {state.kind === 'working' ? (
        <p role="status" className="text-sm text-muted-foreground">
          {t('auth.verify.working')}
        </p>
      ) : null}
      {state.kind === 'verified' ? (
        <Notice variant="success" title={t('auth.verify.success.title')}>
          {t('auth.verify.success.description')}
        </Notice>
      ) : null}
      {state.kind === 'failed' ? <Notice variant="destructive">{t(state.key)}</Notice> : null}
      {state.kind !== 'working' ? (
        <PageLink className={buttonVariants({ variant: 'outline' })} href="/login">
          {t('auth.verify.continue')}
        </PageLink>
      ) : null}
    </div>
  );
}
