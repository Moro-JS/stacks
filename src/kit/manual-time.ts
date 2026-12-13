import { setImmediate } from 'node:timers';

// Injectable time for the queue and the scheduler: real timers in production, a hand-driven
// clock in tests so retries, delays and ticks run instantly and in a fixed order.

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export const realTimers: Timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout),
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: handle => clearInterval(handle as NodeJS.Timeout),
};

export interface ManualTime {
  now(): number;
  timers: Timers;
  /** Moves the clock forward, firing due timers in order and letting async work settle between. */
  advance(ms: number): Promise<void>;
  /** Number of timers still waiting. */
  pending(): number;
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

export function createManualTime(start: number | Date = 0): ManualTime {
  let current = typeof start === 'number' ? start : start.getTime();
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void; every?: number }>();

  const add = (fn: () => void, ms: number, every?: number): number => {
    const id = nextId++;
    timers.set(id, { at: current + Math.max(0, ms), fn, every });
    return id;
  };

  return {
    now: () => current,
    pending: () => timers.size,
    timers: {
      setTimeout: (fn, ms) => add(fn, ms),
      clearTimeout: h => void timers.delete(h as number),
      setInterval: (fn, ms) => add(fn, ms, Math.max(1, ms)),
      clearInterval: h => void timers.delete(h as number),
    },
    async advance(ms) {
      const target = current + ms;
      await settle();
      for (;;) {
        let dueId: number | null = null;
        let nextAt = Infinity;
        for (const [id, t] of timers) {
          if (t.at < nextAt) {
            nextAt = t.at;
            dueId = id;
          }
        }
        if (dueId === null || nextAt > target) break;
        const t = timers.get(dueId)!;
        current = Math.max(current, t.at);
        if (t.every) t.at = current + t.every;
        else timers.delete(dueId);
        t.fn();
        await settle();
      }
      current = target;
      await settle();
    },
  };
}
