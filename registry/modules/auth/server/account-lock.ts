import { createHmac } from 'node:crypto';
import { newId } from '@morojs/stacks/kit';
import {
  affectedRows,
  and,
  dbTime,
  eq,
  insertIfAbsent,
  isNull,
  lt,
  or,
  retryTransaction,
  type Db,
} from '@stack/db';
import { accountLocks } from '@stack/db/schema/auth';

export interface AccountLockOptions {
  /** Failed sign-ins within the window that lock an account. 0 turns the lock off. */
  maxFailures: number;
  windowMinutes: number;
  lockMinutes: number;
  /** Keys the identifier hash, so the stored values cannot be matched against a list of addresses. */
  secret: string;
}

export interface AccountLock {
  enabled: boolean;
  isLocked(email: string): Promise<boolean>;
  recordFailure(email: string): Promise<void>;
  clear(email: string): Promise<void>;
  /** Removes rows whose window and lock are both over; returns how many. */
  purge(): Promise<number>;
}

const MINUTE_MS = 60_000;

/**
 * Per-account throttling of password sign-in, on top of Better Auth's per-address limiter: an
 * attacker spreading guesses over many addresses gets one shared budget for the account. It is
 * keyed by a keyed hash of the normalized address, never the address, and it counts addresses
 * that have no account in exactly the same way, so it cannot tell anyone which addresses exist.
 */
export function createAccountLock(db: Db, options: AccountLockOptions): AccountLock {
  const windowMs = options.windowMinutes * MINUTE_MS;
  const lockMs = options.lockMinutes * MINUTE_MS;
  const keyOf = (email: string): string =>
    createHmac('sha256', options.secret)
      .update(`account-lock:${email.trim().toLowerCase()}`)
      .digest('hex');
  const enabled = options.maxFailures > 0;

  return {
    enabled,

    async isLocked(email) {
      if (!enabled) return false;
      const [row] = await db
        .select({ lockedUntil: accountLocks.lockedUntil })
        .from(accountLocks)
        .where(eq(accountLocks.key, keyOf(email)))
        .limit(1);
      if (!row?.lockedUntil) return false;
      return row.lockedUntil.getTime() > (await dbTime(db)).getTime();
    },

    async recordFailure(email) {
      if (!enabled) return;
      const key = keyOf(email);
      // The row must exist before it can be locked; several first failures may race to create it.
      await insertIfAbsent(db, accountLocks, {
        id: newId(),
        key,
        failures: 0,
        windowStart: await dbTime(db),
        lockedUntil: null,
      });
      await retryTransaction(
        db,
        async tx => {
          const [row] = await tx
            .select()
            .from(accountLocks)
            .where(eq(accountLocks.key, key))
            .limit(1)
            .for('update');
          // A sign-in that succeeded in the meantime cleared the row; that failure no longer counts.
          if (!row) return;
          const now = await dbTime(tx);
          // A new count starts when the window is over or an earlier lock has run out.
          const fresh =
            now.getTime() - row.windowStart.getTime() >= windowMs ||
            (row.lockedUntil !== null && row.lockedUntil.getTime() <= now.getTime());
          const failures = fresh ? 1 : row.failures + 1;
          await tx
            .update(accountLocks)
            .set({
              failures,
              windowStart: fresh ? now : row.windowStart,
              lockedUntil:
                failures >= options.maxFailures
                  ? new Date(now.getTime() + lockMs)
                  : fresh
                    ? null
                    : row.lockedUntil,
            })
            .where(eq(accountLocks.id, row.id));
        },
        { retries: 5 }
      );
    },

    async clear(email) {
      if (!enabled) return;
      await db.delete(accountLocks).where(eq(accountLocks.key, keyOf(email)));
    },

    async purge() {
      const now = await dbTime(db);
      const result = await db
        .delete(accountLocks)
        .where(
          and(
            lt(accountLocks.windowStart, new Date(now.getTime() - windowMs)),
            or(isNull(accountLocks.lockedUntil), lt(accountLocks.lockedUntil, now))
          )
        );
      return affectedRows(result);
    },
  };
}
