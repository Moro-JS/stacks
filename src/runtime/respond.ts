// Response envelope helpers — a consistent `{ success, data }` / `{ success, error }`
// shape that handlers can `return` (MoroJS serializes the returned value as JSON).
// Matches the convention used across MoroJS production apps.

export interface SuccessEnvelope<T> {
  success: true;
  data: T;
  pagination?: Pagination;
}

export interface ErrorEnvelope {
  success: false;
  error: string;
  code?: string;
}

export interface Pagination {
  page: number;
  limit: number;
  total: number;
}

/** Wrap a payload in a success envelope. */
export function ok<T>(data: T, pagination?: Pagination): SuccessEnvelope<T> {
  return pagination ? { success: true, data, pagination } : { success: true, data };
}

/** Build an error envelope (return it, or pass to `res.status(n).json(...)`). */
export function fail(error: string, code?: string): ErrorEnvelope {
  return code ? { success: false, error, code } : { success: false, error };
}

/** Build a pagination block, clamping page/limit to sane bounds. */
export function paginate(page: unknown, limit: unknown, total: number, maxLimit = 100): Pagination {
  const p = Math.max(1, Number.parseInt(String(page ?? 1), 10) || 1);
  const l = Math.max(1, Math.min(maxLimit, Number.parseInt(String(limit ?? 20), 10) || 20));
  return { page: p, limit: l, total };
}
