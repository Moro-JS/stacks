'use client';
import { useLocale, useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { Notice } from '@stack/ui/components/notice';
import { cn } from '@stack/ui/lib/utils';
import { toast } from '@stack/ui/lib/toast';
import { UploadIcon, XIcon } from 'lucide-react';
import { useCallback, useId, useRef, useState, type DragEvent } from 'react';
import { UPLOAD_PATH, type UploadLimits } from '@modules/uploads-contract';
import { errorKey } from '../lib/errors';
import { formatBytes } from '../lib/format';
import { isTypeAllowed, typeLabels } from '../lib/types';

interface Row {
  id: number;
  name: string;
  /** 0 to 100 while sending. */
  progress: number;
  /** A message key and its values when the file was refused or failed. */
  error: { key: string; values?: Record<string, string> } | null;
}

/** Sends one file as the raw body of a PUT, reporting progress; rejects with `{ status, code }`. */
function send(file: File, onProgress: (percent: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const query = new URLSearchParams({ name: file.name });
    if (file.type) query.set('type', file.type);
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `${UPLOAD_PATH}?${query}`);
    // The bytes travel as an opaque body whatever the file is; the real type is in the query.
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) onProgress(Math.round((event.loaded / event.total) * 100));
    };
    xhr.onerror = () => reject({ status: 0, code: 'network_error' });
    xhr.onload = () => {
      let envelope: { success?: boolean; code?: string } | null = null;
      try {
        envelope = JSON.parse(xhr.responseText);
      } catch {
        envelope = null;
      }
      if (xhr.status >= 200 && xhr.status < 300 && envelope?.success) resolve();
      else reject({ status: xhr.status, code: envelope?.code });
    };
    xhr.send(file);
  });
}

/**
 * A button and a drop area that upload files to the uploads module, with progress and a plain
 * message for each refusal. It shows the project's limits, so what it says always matches what
 * the server enforces.
 */
export function UploadControl({
  limits,
  onUploaded,
}: {
  limits: UploadLimits;
  /** Called once after a batch in which at least one file was stored. */
  onUploaded?: () => void;
}) {
  const t = useT();
  const locale = useLocale();
  const input = useRef<HTMLInputElement>(null);
  const hintId = useId();
  const [dragging, setDragging] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);
  const counter = useRef(0);

  const patch = useCallback((id: number, change: Partial<Row>) => {
    setRows(current => current.map(row => (row.id === id ? { ...row, ...change } : row)));
  }, []);

  const start = useCallback(
    async (picked: File[]) => {
      if (picked.length === 0) return;
      setBusy(true);
      // A new batch replaces the messages of the last one.
      const batch: Row[] = picked.map(file => ({
        id: (counter.current += 1),
        name: file.name,
        progress: 0,
        error: null,
      }));
      setRows(batch);
      let stored = 0;
      for (const [index, file] of picked.entries()) {
        const row = batch[index]!;
        // The quick checks the browser can do; the server repeats them.
        if (file.size > limits.maxFileBytes) {
          patch(row.id, {
            error: {
              key: 'uploads.error.file_too_large',
              values: { max: formatBytes(limits.maxFileBytes, locale) },
            },
          });
          continue;
        }
        if (file.type && !isTypeAllowed(file.type, limits.allowedTypes)) {
          patch(row.id, { error: { key: 'uploads.error.type_not_allowed' } });
          continue;
        }
        try {
          await send(file, percent => patch(row.id, { progress: percent }));
          patch(row.id, { progress: 100 });
          stored += 1;
        } catch (error) {
          patch(row.id, {
            error: {
              key: errorKey(error),
              values: { max: formatBytes(limits.maxFileBytes, locale) },
            },
          });
        }
      }
      setBusy(false);
      if (stored > 0) {
        toast.success(
          stored === 1
            ? t('uploads.upload.doneOne')
            : t('uploads.upload.done', { count: String(stored) })
        );
        onUploaded?.();
      }
    },
    [limits, locale, onUploaded, patch, t]
  );

  function onDrop(event: DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    if (!busy) void start(Array.from(event.dataTransfer.files));
  }

  const labels = typeLabels(limits.allowedTypes, name =>
    ['image', 'audio', 'video', 'text'].includes(name) ? t(`uploads.family.${name}`) : `${name}/*`
  );

  return (
    <div className="grid gap-3">
      <div
        data-testid="upload-dropzone"
        onDragOver={event => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={onDrop}
        className={cn(
          'flex flex-col items-center gap-3 rounded-xl border border-dashed px-6 py-8 text-center transition-colors',
          dragging ? 'border-primary bg-muted' : 'bg-card'
        )}
      >
        <span className="flex size-10 items-center justify-center rounded-full bg-muted text-muted-foreground">
          <UploadIcon aria-hidden="true" className="size-5" />
        </span>
        <p className="text-sm font-medium">{t('uploads.drop.prompt')}</p>
        <input
          ref={input}
          type="file"
          multiple
          hidden
          data-testid="upload-input"
          aria-describedby={hintId}
          onChange={event => {
            const picked = Array.from(event.target.files ?? []);
            // Picking the same file twice in a row must still fire.
            event.target.value = '';
            void start(picked);
          }}
        />
        <Button disabled={busy} onClick={() => input.current?.click()}>
          {busy ? t('uploads.upload.working') : t('uploads.upload.choose')}
        </Button>
        <p id={hintId} className="max-w-prose text-xs text-muted-foreground">
          {t('uploads.limits.size', { max: formatBytes(limits.maxFileBytes, locale) })}{' '}
          {limits.allowedTypes === '*'
            ? t('uploads.limits.anyType')
            : labels.length === 0
              ? t('uploads.limits.noTypes')
              : t('uploads.limits.types', { types: labels.join(', ') })}
          {limits.maxFiles !== null
            ? ` ${t('uploads.limits.files', {
                used: String(limits.used.files),
                max: String(limits.maxFiles),
              })}`
            : ''}
          {limits.maxTotalBytes !== null
            ? ` ${t('uploads.limits.space', {
                used: formatBytes(limits.used.bytes, locale),
                max: formatBytes(limits.maxTotalBytes, locale),
              })}`
            : ''}
        </p>
      </div>

      {rows.length > 0 ? (
        <ul className="grid gap-2" aria-live="polite">
          {rows.map(row => (
            <li key={row.id} className="grid gap-1 text-sm" data-testid="upload-row">
              {row.error ? (
                <Notice variant="destructive">
                  <span className="font-medium">{row.name}</span>
                  {': '}
                  {t(row.error.key, row.error.values)}
                </Notice>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate">{row.name}</span>
                    <span className="text-xs text-muted-foreground">{row.progress}%</span>
                  </div>
                  <progress
                    value={row.progress}
                    max={100}
                    aria-label={t('uploads.upload.progress', { name: row.name })}
                    className="h-1.5 w-full overflow-hidden rounded-full [&::-moz-progress-bar]:bg-primary [&::-webkit-progress-bar]:bg-muted [&::-webkit-progress-value]:bg-primary"
                  />
                </>
              )}
            </li>
          ))}
        </ul>
      ) : null}
      {rows.length > 0 && !busy ? (
        <div>
          <Button variant="ghost" size="sm" onClick={() => setRows([])}>
            <XIcon aria-hidden="true" />
            {t('uploads.upload.dismiss')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
