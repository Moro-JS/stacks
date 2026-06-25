// Minimal HS256 JWT (sign + verify) using node's crypto — no external dependency.
// Tokens carry { userId, email, role, iat, exp }.
import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';

const b64url = (input: Buffer | string): string => Buffer.from(input).toString('base64url');

export interface JwtPayload {
  userId: string;
  email: string;
  role: string;
  iat: number;
  exp: number;
  [key: string]: unknown;
}

export function signJwt(
  payload: { userId: string; email: string; role: string },
  secret: string,
  expiresInSeconds: number
): string {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  // `jti` (random) keeps every token unique even when issued in the same second,
  // so two sessions for the same user never collide on the session-token column.
  const body = b64url(
    JSON.stringify({ ...payload, jti: randomBytes(8).toString('hex'), iat: now, exp: now + expiresInSeconds })
  );
  const data = `${header}.${body}`;
  const signature = createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${signature}`;
}

export function verifyJwt(token: string, secret: string): JwtPayload | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, signature] = parts;
  const data = `${header}.${body}`;
  const expected = createHmac('sha256', secret).update(data).digest('base64url');
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let payload: JwtPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (typeof payload.exp === 'number' && Math.floor(Date.now() / 1000) >= payload.exp) {
    return null; // expired
  }
  return payload;
}
