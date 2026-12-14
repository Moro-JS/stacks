'use client';
import { useT } from '@morojs/stacks/web/react';
import { Notice } from '@stack/ui/components/notice';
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
        <Notice ref={alertRef} tabIndex={-1} variant="destructive" className="outline-none">
          {t(error)}
        </Notice>
      ) : null}
      {notice ? <Notice variant="success">{t(notice)}</Notice> : null}
    </>
  );
}
