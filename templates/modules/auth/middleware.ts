// Global identity middleware + route guards.
//
// `authMiddleware` runs on every request: it reads the token (cookie or Bearer),
// verifies the JWT, confirms a live session row exists (so logout/revocation is
// instant — a valid JWT alone is not enough), loads the user, and sets `req.auth`.
// It never rejects; the guards do that.
import { authConfig } from './config.js';
import { verifyJwt } from './jwt.js';
import { store } from './store.js';

type Next = (err?: unknown) => void;

const UNAUTHED = { isAuthenticated: false, user: null, sessionId: null };

function readCookie(req: any, name: string): string | undefined {
  if (req?.cookies?.[name]) return req.cookies[name];
  const header: string | undefined = req?.headers?.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return undefined;
}

function extractToken(req: any): string | undefined {
  const cookie = readCookie(req, authConfig.cookieName);
  if (cookie) return cookie;
  const header: string | undefined = req?.headers?.authorization;
  if (header && header.startsWith('Bearer ')) return header.slice(7);
  return undefined;
}

export function authMiddleware(req: any, _res: any, next: Next): void {
  try {
    const token = extractToken(req);
    if (!token) {
      req.auth = UNAUTHED;
      return next();
    }
    const payload = verifyJwt(token, authConfig.secret);
    if (!payload) {
      req.auth = UNAUTHED;
      return next();
    }
    const session = store.getSessionByToken(token);
    if (!session) {
      req.auth = UNAUTHED;
      return next();
    }
    const user = store.getUserById(payload.userId);
    if (!user || !user.is_active) {
      req.auth = UNAUTHED;
      return next();
    }
    // Clean, public-facing identity (no password/lockout fields, no raw DB columns).
    req.auth = {
      isAuthenticated: true,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        roles: [user.role],
        permissions: [],
      },
      sessionId: session.id,
    };
    req.user = req.auth.user;
    next();
  } catch {
    req.auth = UNAUTHED;
    next();
  }
}

function unauthorized(res: any): void {
  if (typeof res.unauthorized === 'function') return res.unauthorized('Authentication required');
  res.status(401).json({ success: false, error: 'Authentication required' });
}
function forbidden(res: any, message: string): void {
  if (typeof res.forbidden === 'function') return res.forbidden(message);
  res.status(403).json({ success: false, error: message });
}

export const requireAuth = () => (req: any, res: any, next: Next) => {
  if (req.auth?.isAuthenticated) return next();
  unauthorized(res);
};

export const requireRole =
  (roles: string | string[]) => (req: any, res: any, next: Next) => {
    const allowed = (Array.isArray(roles) ? roles : [roles]).map(r => r.toLowerCase());
    if (!req.auth?.isAuthenticated) return unauthorized(res);
    if (allowed.includes(String(req.auth.user.role).toLowerCase())) return next();
    forbidden(res, `Requires role: ${allowed.join(' or ')}`);
  };

export const requireAdmin = () => requireRole('admin');

export const requirePermission =
  (permissions: string | string[]) => (req: any, res: any, next: Next) => {
    const required = Array.isArray(permissions) ? permissions : [permissions];
    if (!req.auth?.isAuthenticated) return unauthorized(res);
    const held: string[] = req.auth.user.permissions || [];
    if (required.every(p => held.includes(p))) return next();
    forbidden(res, `Requires permission: ${required.join(', ')}`);
  };
