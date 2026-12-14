// Finishes what a process left half done, so nothing is stranded: a `pending` row whose upload
// never completed (its bytes, if any, are removed) and a `deleting` row nobody retried.
import { dbTime, type Db, type Tx } from '@stack/db';
import type { KitLogger } from '@morojs/stacks/kit';
import * as svc from './service.js';

// A `pending` row is a file whose bytes were being stored; an upload is over long before this.
export const PENDING_STALE_MS = 60 * 60 * 1000;
// A `deleting` row is retried by the person's own next DELETE; the sweep only picks up the ones nobody retried.
export const DELETING_STALE_MS = 5 * 60 * 1000;
export const SWEEP_BATCH = 100;

export interface SweepDeps {
  db: Db;
  deleteObject(key: string): Promise<void>;
  emitDeleted(tx: Tx, file: svc.StoredFile): Promise<unknown>;
  log: KitLogger;
  now?: () => Promise<Date>;
  pendingMs?: number;
  deletingMs?: number;
}

/** Returns how many rows were removed. A row whose object cannot be removed is kept for the next run. */
export async function sweepUnfinished(deps: SweepDeps): Promise<number> {
  const now = await (deps.now ?? (() => dbTime(deps.db)))();
  const stale = await svc.findStale(deps.db, now, {
    pendingMs: deps.pendingMs ?? PENDING_STALE_MS,
    deletingMs: deps.deletingMs ?? DELETING_STALE_MS,
    limit: SWEEP_BATCH,
  });
  let removed = 0;
  for (const file of stale) {
    try {
      await deps.deleteObject(file.storageKey);
      const done = await svc.removeRow(
        deps.db,
        file,
        file.status === 'deleting' ? deps.emitDeleted : undefined
      );
      if (done) removed += 1;
    } catch (error) {
      deps.log.error(
        `Sweep could not remove "${file.storageKey}": ${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return removed;
}
