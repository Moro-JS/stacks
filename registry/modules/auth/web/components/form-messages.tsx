'use client';
import { useT } from '@morojs/stacks/web/react';
import { Alert } from '@stack/ui';
import type { Ref } from 'react';

/** The form-level error (focusable, so keyboard users land on it) and success note. */
export function FormMessages({
  error,
  notice,
  alertRef,
}: {
  error?: string | null;
  notice?: string | null;
  alertRef?: Ref<HTMLDivElement>;
}) {
  const t = useT();
  return (
    <>
      {error ? (
        <Alert ref={alertRef} tabIndex={-1} variant="destructive" className="outline-none">
          {t(error)}
        </Alert>
      ) : null}
      {notice ? <Alert variant="success">{t(notice)}</Alert> : null}
    </>
  );
}
