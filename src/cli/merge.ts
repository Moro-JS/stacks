// Three-way merging for `update`: line-based diff3 for text, structural merge for module.json.
// The text merge is built on the `diff` package already installed (no new dependency): it diffs
// base against each side into hunks, then walks both hunk lists together. Changes that touch or
// overlap are a conflict unless both sides made the same change.
import { diffArrays } from 'diff';

interface Hunk {
  /** Replaces base[start, end) with `lines`. */
  start: number;
  end: number;
  lines: string[];
}

export interface TextMerge {
  text: string;
  conflicts: number;
}

/** Splits keeping each line's terminator, so a missing final newline survives the merge. */
const split = (text: string): string[] => (text === '' ? [] : text.split(/(?<=\n)/));

function hunks(base: string[], side: string[]): Hunk[] {
  const out: Hunk[] = [];
  let at = 0;
  for (const part of diffArrays(base, side)) {
    const count = part.value.length;
    if (part.added) {
      const last = out[out.length - 1];
      if (last && last.end === at) last.lines.push(...part.value);
      else out.push({ start: at, end: at, lines: [...part.value] });
    } else if (part.removed) {
      const last = out[out.length - 1];
      if (last && last.end === at) {
        last.end = at + count;
      } else out.push({ start: at, end: at + count, lines: [] });
      at += count;
    } else at += count;
  }
  return out;
}

/** The side's text for base[start, end), given the side's hunks that fall inside it. */
function render(base: string[], start: number, end: number, inside: Hunk[]): string[] {
  const out: string[] = [];
  let at = start;
  for (const h of inside) {
    out.push(...base.slice(at, h.start), ...h.lines);
    at = h.end;
  }
  out.push(...base.slice(at, end));
  return out;
}

/**
 * Merges `ours` and `theirs`, both derived from `base`. Conflicting regions are written with
 * `<<<<<<< yours`, `=======` and `>>>>>>> <label>` markers. Line endings follow `ours`.
 */
export function mergeText(base: string, ours: string, theirs: string, label: string): TextMerge {
  const crlf = ours.includes('\r\n');
  const lf = (s: string): string => s.replace(/\r\n/g, '\n');
  const b = split(lf(base));
  const o = split(lf(ours));
  const t = split(lf(theirs));
  const ho = hunks(b, o);
  const ht = hunks(b, t);
  const out: string[] = [];
  let conflicts = 0;
  let at = 0;
  let i = 0;
  let j = 0;
  while (i < ho.length || j < ht.length) {
    const first = !ht[j] || (ho[i] && ho[i].start <= ht[j].start) ? ho[i] : ht[j];
    const start = first.start;
    let end = first.end;
    const mine: Hunk[] = [];
    const theirsInside: Hunk[] = [];
    // Grow the region until no further hunk from either side touches it.
    for (let moved = true; moved; ) {
      moved = false;
      if (ho[i] && ho[i].start <= end) {
        mine.push(ho[i]);
        end = Math.max(end, ho[i++].end);
        moved = true;
      }
      if (ht[j] && ht[j].start <= end) {
        theirsInside.push(ht[j]);
        end = Math.max(end, ht[j++].end);
        moved = true;
      }
    }
    out.push(...b.slice(at, start));
    const ours2 = render(b, start, end, mine);
    const theirs2 = render(b, start, end, theirsInside);
    if (theirsInside.length === 0) out.push(...ours2);
    else if (mine.length === 0) out.push(...theirs2);
    else if (ours2.join('') === theirs2.join('')) out.push(...ours2);
    else {
      conflicts++;
      const nl = (lines: string[]): string[] =>
        lines.length > 0 && !lines[lines.length - 1].endsWith('\n')
          ? [...lines.slice(0, -1), `${lines[lines.length - 1]}\n`]
          : lines;
      out.push('<<<<<<< yours\n', ...nl(ours2), '=======\n', ...nl(theirs2), `>>>>>>> ${label}\n`);
    }
    at = end;
  }
  out.push(...b.slice(at));
  const text = out.join('');
  return { text: crlf ? text.replace(/\n/g, '\r\n') : text, conflicts };
}

// ---- manifest ---------------------------------------------------------------------------------

export interface ManifestConflict {
  /** Dotted path of the field, for example `env.TENANCY_INVITE_TTL_HOURS.default`. */
  field: string;
  yours: unknown;
  theirs: unknown;
}

export interface ManifestMerge {
  merged: Record<string, unknown>;
  /** Fields that changed upstream and were taken. */
  taken: string[];
  conflicts: ManifestConflict[];
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Field-by-field three-way merge of two manifests: an upstream change to a field is taken unless
 * you changed the same field differently, which is a conflict (your value is kept in the file and
 * both values are reported). Objects merge by key; arrays and scalars are one field each.
 */
export function mergeManifest(
  base: Record<string, unknown>,
  ours: Record<string, unknown>,
  theirs: Record<string, unknown>
): ManifestMerge {
  const taken: string[] = [];
  const conflicts: ManifestConflict[] = [];
  const walk = (
    b: unknown,
    o: unknown,
    t: unknown,
    path: string
  ): { keep: boolean; value?: unknown } => {
    if (same(o, t)) return { keep: o !== undefined, value: o };
    if (same(o, b)) {
      if (path) taken.push(path);
      return { keep: t !== undefined, value: t };
    }
    if (same(t, b)) return { keep: o !== undefined, value: o };
    if (isObject(o) && isObject(t) && (isObject(b) || b === undefined)) {
      const out: Record<string, unknown> = {};
      const keys = [...new Set([...Object.keys(o), ...Object.keys(t), ...Object.keys(b ?? {})])];
      // Your key order first, then the new keys in upstream's order.
      const order = [...Object.keys(o), ...Object.keys(t).filter(k => !(k in o))];
      for (const k of keys.filter(k => !order.includes(k))) order.push(k);
      for (const k of order) {
        const r = walk(isObject(b) ? b[k] : undefined, o[k], t[k], path ? `${path}.${k}` : k);
        if (r.keep) out[k] = r.value;
      }
      return { keep: true, value: out };
    }
    conflicts.push({ field: path, yours: o, theirs: t });
    return { keep: o !== undefined, value: o };
  };
  const r = walk(base, ours, theirs, '');
  return { merged: (r.value ?? ours) as Record<string, unknown>, taken, conflicts };
}
