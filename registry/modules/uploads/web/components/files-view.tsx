'use client';
import { useLocale, useT } from '@morojs/stacks/web/react';
import { Button } from '@stack/ui/components/button';
import { DialogCloseButton } from '@stack/ui/components/dialog-close-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@stack/ui/components/dialog';
import { EmptyState } from '@stack/ui/components/empty-state';
import { Notice } from '@stack/ui/components/notice';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@stack/ui/components/table';
import { toast } from '@stack/ui/lib/toast';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import type { FileList, UploadLimits, UploadedFile } from '@modules/uploads-contract';
import { errorKey } from '../lib/errors';
import { formatBytes, formatDate } from '../lib/format';
import { useUploadsApi } from '../lib/use-api';
import { UploadControl } from './upload-control';

/** Starts a download without leaving the page: a link that is clicked once and thrown away. */
function startDownload(url: string, name: string) {
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.rel = 'noopener';
  link.target = '_blank';
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function FilesView({
  initial,
  limits,
  canWrite,
  canDelete,
}: {
  initial: FileList;
  limits: UploadLimits;
  canWrite: boolean;
  canDelete: boolean;
}) {
  const t = useT();
  const locale = useLocale();
  const api = useUploadsApi();
  const router = useRouter();
  const [refreshing, startRefresh] = useTransition();

  // Older pages loaded with "Show more"; a refresh starts again from the newest.
  const [older, setOlder] = useState<FileList | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<UploadedFile | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [linking, setLinking] = useState<string | null>(null);

  const items = [...initial.items, ...(older?.items ?? [])];
  const nextCursor = older ? older.nextCursor : initial.nextCursor;

  function reload() {
    setOlder(null);
    startRefresh(() => router.refresh());
  }

  async function showMore() {
    if (!nextCursor) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await api.list({ query: { cursor: nextCursor, limit: 25 } });
      setOlder({ items: [...(older?.items ?? []), ...page.items], nextCursor: page.nextCursor });
    } catch (err) {
      setError(errorKey(err));
    } finally {
      setLoadingMore(false);
    }
  }

  async function download(file: UploadedFile) {
    setLinking(file.id);
    setError(null);
    try {
      const link = await api.link({ params: { id: file.id } });
      startDownload(link.url, file.name);
    } catch (err) {
      setError(errorKey(err));
      // The file may be gone (deleted elsewhere): catch up.
      if ((err as { status?: number } | null)?.status === 404) reload();
    } finally {
      setLinking(null);
    }
  }

  async function confirmDelete() {
    if (!pendingDelete) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.remove({ params: { id: pendingDelete.id } });
      toast.success(t('uploads.delete.done', { name: pendingDelete.name }));
      setPendingDelete(null);
      reload();
    } catch (err) {
      if ((err as { status?: number } | null)?.status === 404) {
        // Already gone: nothing left to do but show the list as it is.
        setPendingDelete(null);
        reload();
      } else {
        setDeleteError(errorKey(err));
      }
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="grid gap-8">
      {canWrite ? <UploadControl limits={limits} onUploaded={reload} /> : null}

      {error ? <Notice variant="destructive">{t(error)}</Notice> : null}

      {items.length === 0 ? (
        <EmptyState
          icon="file"
          title={t('uploads.empty.title')}
          description={t(canWrite ? 'uploads.empty.description' : 'uploads.empty.readOnly')}
        />
      ) : (
        <section aria-busy={refreshing} className="grid gap-3">
          <Table aria-label={t('uploads.list.label')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('uploads.list.name')}</TableHead>
                <TableHead>{t('uploads.list.type')}</TableHead>
                <TableHead>{t('uploads.list.size')}</TableHead>
                <TableHead>{t('uploads.list.date')}</TableHead>
                <TableHead>
                  <span className="sr-only">{t('uploads.list.actions')}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map(file => (
                <TableRow key={file.id} data-file={file.id}>
                  <TableCell className="max-w-64 truncate font-medium" title={file.name}>
                    {file.name}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{file.contentType}</TableCell>
                  <TableCell>{formatBytes(file.size, locale)}</TableCell>
                  <TableCell>{formatDate(file.createdAt, locale)}</TableCell>
                  <TableCell>
                    <div className="flex justify-end gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={linking === file.id}
                        onClick={() => download(file)}
                        aria-label={t('uploads.action.downloadFile', { name: file.name })}
                      >
                        {t('uploads.action.download')}
                      </Button>
                      {canDelete ? (
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            setDeleteError(null);
                            setPendingDelete(file);
                          }}
                          aria-label={t('uploads.action.deleteFile', { name: file.name })}
                        >
                          {t('uploads.action.delete')}
                        </Button>
                      ) : null}
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {nextCursor ? (
            <div>
              <Button variant="outline" disabled={loadingMore} onClick={showMore}>
                {loadingMore ? t('uploads.list.loading') : t('uploads.list.more')}
              </Button>
            </div>
          ) : null}
        </section>
      )}

      <Dialog
        open={pendingDelete !== null}
        onOpenChange={(open: boolean) => {
          // A dialog that is mid-request stays open so the outcome is not lost.
          if (!open && !deleting) setPendingDelete(null);
        }}
      >
        <DialogContent showCloseButton={false}>
          <DialogCloseButton label={t('uploads.delete.close')} />
          <DialogHeader>
            <DialogTitle>{t('uploads.delete.title')}</DialogTitle>
            <DialogDescription>
              {t('uploads.delete.body', { name: pendingDelete?.name ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {deleteError ? <Notice variant="destructive">{t(deleteError)}</Notice> : null}
          <DialogFooter>
            <Button variant="outline" disabled={deleting} onClick={() => setPendingDelete(null)}>
              {t('uploads.delete.cancel')}
            </Button>
            <Button variant="destructive" disabled={deleting} onClick={confirmDelete}>
              {deleting ? t('uploads.delete.working') : t('uploads.delete.confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
