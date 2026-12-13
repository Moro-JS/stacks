// Schedules: parsing `{ every }` and five-field UTC cron, finding the due tick, and the ticker
// that enqueues each schedule's job. Every worker runs a ticker; the dedupe key
// `<name>:<tick>` makes exactly one enqueue win, so no leader election is needed.
import type { QueueCapability } from './capabilities.js';
import { describeError } from './errors.js';
import type { KitLogger } from './logger.js';
import type { Timers } from './manual-time.js';

export type ParsedSchedule =
  | { kind: 'every'; ms: number; source: string }
  | { kind: 'cron'; source: string; cron: CronFields };

interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domAny: boolean;
  dowAny: boolean;
}

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const MINUTE = 60_000;

function parseEvery(value: string): ParsedSchedule {
  const m = /^(\d+)(s|m|h|d)$/.exec(value);
  if (!m || Number(m[1]) < 1) {
    throw new Error(
      `Invalid schedule interval "${value}": use a number and s, m, h or d, e.g. "5m"`
    );
  }
  return { kind: 'every', ms: Number(m[1]) * UNIT_MS[m[2]], source: value };
}

function parseField(text: string, min: number, max: number, label: string): Set<number> {
  const out = new Set<number>();
  const fail = (why: string): never => {
    throw new Error(`Invalid cron ${label} field "${text}": ${why}`);
  };
  for (const part of text.split(',')) {
    const m = /^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/.exec(part);
    if (!m) return fail('expected *, a number, a range, a list or a step');
    const step = m[2] === undefined ? 1 : Number(m[2]);
    if (step < 1) fail('step must be at least 1');
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      const [a, b] = m[1].split('-');
      lo = Number(a);
      hi = b === undefined ? (m[2] === undefined ? lo : max) : Number(b);
    }
    if (lo < min || hi > max) fail(`values must be between ${min} and ${max}`);
    if (lo > hi) fail('range start is after its end');
    for (let v = lo; v <= hi; v += step) out.add(v);
  }
  return out;
}

function parseCron(expr: string): ParsedSchedule {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(`Invalid cron "${expr}": expected five fields (minute hour day month weekday)`);
  }
  const dow = parseField(parts[4], 0, 7, 'weekday');
  if (dow.delete(7)) dow.add(0); // 7 is Sunday too
  const cron: CronFields = {
    minute: parseField(parts[0], 0, 59, 'minute'),
    hour: parseField(parts[1], 0, 23, 'hour'),
    dom: parseField(parts[2], 1, 31, 'day-of-month'),
    month: parseField(parts[3], 1, 12, 'month'),
    dow,
    domAny: parts[2].startsWith('*'),
    dowAny: parts[4].startsWith('*'),
  };
  const parsed: ParsedSchedule = { kind: 'cron', source: expr, cron };
  // Reject expressions that can never fire (e.g. 31 February) instead of ticking forever.
  if (!dueTickOrNull(parsed, new Date(Date.UTC(2032, 0, 1)))) {
    throw new Error(`Invalid cron "${expr}": it never matches a real date`);
  }
  return parsed;
}

export function parseSchedule(spec: { every: string } | { cron: string }): ParsedSchedule {
  const s = spec as { every?: unknown; cron?: unknown };
  if (typeof s?.every === 'string' && s.cron === undefined) return parseEvery(s.every);
  if (typeof s?.cron === 'string' && s.every === undefined) return parseCron(s.cron);
  throw new Error('A schedule is either { every: "5m" } or { cron: "0 * * * *" }');
}

function dayMatches(c: CronFields, d: Date): boolean {
  const domOk = c.dom.has(d.getUTCDate());
  const dowOk = c.dow.has(d.getUTCDay());
  // As in Vixie cron: with both fields restricted, either may match.
  if (!c.domAny && !c.dowAny) return domOk || dowOk;
  return domOk && dowOk;
}

function dueTickOrNull(s: ParsedSchedule, now: Date): Date | null {
  const t = now.getTime();
  if (s.kind === 'every') return new Date(Math.floor(t / s.ms) * s.ms);
  const c = s.cron;
  let cur = new Date(Math.floor(t / MINUTE) * MINUTE);
  const floor = t - 8 * 366 * 86_400_000;
  while (cur.getTime() > floor) {
    const y = cur.getUTCFullYear();
    const mo = cur.getUTCMonth();
    const day = cur.getUTCDate();
    const h = cur.getUTCHours();
    if (!c.month.has(mo + 1)) cur = new Date(Date.UTC(y, mo, 1) - MINUTE);
    else if (!dayMatches(c, cur)) cur = new Date(Date.UTC(y, mo, day) - MINUTE);
    else if (!c.hour.has(h)) cur = new Date(Date.UTC(y, mo, day, h) - MINUTE);
    else if (!c.minute.has(cur.getUTCMinutes())) cur = new Date(cur.getTime() - MINUTE);
    else return cur;
  }
  return null;
}

/**
 * The most recent tick at or before `now`. Intervals are aligned to the Unix epoch (so `1d` ticks
 * at 00:00 UTC) and cron ticks are whole UTC minutes; both are the same on every worker.
 */
export function dueTick(schedule: ParsedSchedule, now: Date): Date {
  const tick = dueTickOrNull(schedule, now);
  if (!tick) throw new Error(`Schedule "${schedule.source}" has no tick in the last 8 years`);
  return tick;
}

export interface SchedulerOptions {
  queue: QueueCapability;
  now: () => number;
  timers: Timers;
  log: KitLogger;
  /** How often the ticker looks for a new tick. Default 1000 ms. */
  pollMs?: number;
  /** How old a tick may be and still be enqueued by a worker's first poll. Default: the interval, or 24 h for cron. */
  catchUpMs?: number;
}

export interface Scheduler {
  add(name: string, schedule: ParsedSchedule): void;
  start(): void;
  stop(): void;
  /** One poll: enqueues every schedule whose tick has advanced. Exposed for tests. */
  poll(): Promise<void>;
}

export function createScheduler(options: SchedulerOptions): Scheduler {
  const entries = new Map<string, { schedule: ParsedSchedule; last: number | null }>();
  let handle: unknown = null;
  let polling = false;

  const catchUpWindow = (schedule: ParsedSchedule): number =>
    options.catchUpMs ?? (schedule.kind === 'every' ? schedule.ms : 86_400_000);

  async function poll(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      const now = new Date(options.now());
      for (const [name, entry] of entries) {
        const tick = dueTick(entry.schedule, now).getTime();
        const first = entry.last === null;
        if (!first && tick <= entry.last!) continue;
        // On its first poll a worker enqueues the tick it may have missed while no worker was
        // alive, but only if that tick is recent; the dedupe key stops a double run.
        if (first && now.getTime() - tick > catchUpWindow(entry.schedule)) {
          entry.last = tick;
          continue;
        }
        const iso = new Date(tick).toISOString();
        try {
          await options.queue.enqueue(name, { tick: iso }, { dedupeKey: `${name}:${iso}` });
          entry.last = tick;
        } catch (err) {
          options.log.error(`Could not enqueue scheduled job ${name}: ${describeError(err)}`);
        }
      }
    } finally {
      polling = false;
    }
  }

  return {
    add(name, schedule) {
      if (entries.has(name)) throw new Error(`Scheduled job "${name}" is registered twice`);
      entries.set(name, { schedule, last: null });
    },
    start() {
      if (handle !== null) return;
      void poll(); // catch up on a just-missed tick now, not a poll interval later
      handle = options.timers.setInterval(() => void poll(), options.pollMs ?? 1000);
    },
    stop() {
      if (handle !== null) options.timers.clearInterval(handle);
      handle = null;
    },
    poll,
  };
}
