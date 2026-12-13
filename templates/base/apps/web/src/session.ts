import type { ShellSession } from '@morojs/stacks/web';
import { headers } from 'next/headers';
import { cache } from 'react';
import { apiBase } from './api-url';

export const EMPTY_SESSION: ShellSession = { user: null, org: null, permissions: [] };

export type SessionResult =
  | { ok: true; session: ShellSession }
  | { ok: false; reason: 'unreachable' | 'invalid' };

function isSession(value: unknown): value is ShellSession {
  const v = value as ShellSession | null;
  return (
    typeof v === 'object' &&
    v !== null &&
    'user' in v &&
    'org' in v &&
    Array.isArray(v.permissions)
  );
}

/**
 * Asks the api who is calling, once per request. An api that cannot be reached is a result, not
 * an exception, so the shell can say so instead of crashing.
 */
export const loadSession = cache(async (): Promise<SessionResult> => {
  const incoming = await headers();
  const forwarded: Record<string, string> = {};
  for (const name of ['cookie', 'authorization', 'accept-language', 'x-forwarded-for']) {
    const value = incoming.get(name);
    if (value) forwarded[name] = value;
  }
  try {
    const res = await fetch(`${apiBase()}/api/stack/session`, {
      headers: { accept: 'application/json', ...forwarded },
      cache: 'no-store',
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return { ok: false, reason: 'invalid' };
    const body = (await res.json()) as { success?: boolean; data?: unknown };
    if (body.success !== true || !isSession(body.data)) return { ok: false, reason: 'invalid' };
    return { ok: true, session: body.data };
  } catch {
    return { ok: false, reason: 'unreachable' };
  }
});

/** The session, or an empty one when the api cannot answer. */
export async function sessionOrEmpty(): Promise<ShellSession> {
  const result = await loadSession();
  return result.ok ? result.session : EMPTY_SESSION;
}
