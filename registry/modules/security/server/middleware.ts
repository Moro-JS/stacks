// The request-time half of the module: header and CORS decisions as plain functions over a
// request and a response, so they can be tested without a server.
import type { SecurityOptions } from './options.js';

type Req = { method?: string; headers: Record<string, unknown>; secure?: boolean };
type Res = {
  setHeader(name: string, value: string): unknown;
  getHeader?(name: string): unknown;
  removeHeader?(name: string): unknown;
  status(code: number): Res;
  json(body: unknown): unknown;
  end(): unknown;
};

export interface SecurityRuntime {
  /** Headers and CORS headers for a response; never answers the request. */
  decorate(req: Req, res: Res): void;
  /** `(req, res, next)` middleware: decorates, answers preflights, enforces the body limit. */
  middleware(req: Req, res: Res, next: () => void): void;
}

export interface RuntimeOptions {
  /** True when Strict-Transport-Security may be sent (it is not in development). */
  hsts: boolean;
}

const headerOf = (req: Req, name: string): string | undefined => {
  const raw = req.headers?.[name];
  return typeof raw === 'string' && raw !== '' ? raw : undefined;
};

function addVary(res: Res, ...names: string[]): void {
  const current = res.getHeader?.('Vary');
  const existing = Array.isArray(current) ? current.join(', ') : current ? String(current) : '';
  if (existing.trim() === '*') return;
  const have = new Set(
    existing
      .split(',')
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const missing = names.filter(n => !have.has(n.toLowerCase()));
  if (missing.length === 0) return;
  res.setHeader('Vary', existing ? `${existing}, ${missing.join(', ')}` : missing.join(', '));
}

export function createSecurity(options: SecurityOptions, runtime: RuntimeOptions): SecurityRuntime {
  const h = options.headers;

  // The headers that never depend on the request, built once.
  const fixed: [string, string][] = [];
  if (h.contentTypeOptions) fixed.push(['X-Content-Type-Options', h.contentTypeOptions]);
  if (h.referrerPolicy) fixed.push(['Referrer-Policy', h.referrerPolicy]);
  if (h.frameOptions) fixed.push(['X-Frame-Options', h.frameOptions]);
  if (h.crossOriginResourcePolicy) {
    fixed.push(['Cross-Origin-Resource-Policy', h.crossOriginResourcePolicy]);
  }
  if (h.contentSecurityPolicy) fixed.push(['Content-Security-Policy', h.contentSecurityPolicy]);

  let hstsValue: string | null = null;
  if (h.strictTransportSecurity && runtime.hsts) {
    const s = h.strictTransportSecurity;
    hstsValue =
      `max-age=${s.maxAgeSeconds}` +
      (s.includeSubDomains ? '; includeSubDomains' : '') +
      (s.preload ? '; preload' : '');
  }

  const c = options.cors;
  const corsOn = c.origins.length > 0;
  const wildcard = c.origins.includes('*');
  const credentials = c.credentials ?? corsOn;
  const allowed = new Set(c.origins);
  const preflight: [string, string][] = [
    ['Access-Control-Allow-Methods', c.methods.join(', ')],
    ['Access-Control-Allow-Headers', c.allowedHeaders.join(', ')],
    ['Access-Control-Max-Age', String(c.maxAgeSeconds)],
  ];
  const exposed = c.exposedHeaders.join(', ');

  /** The origin to echo back, or null when this one is not allowed (or none was sent). */
  const originFor = (req: Req): string | null => {
    const origin = headerOf(req, 'origin');
    if (!origin) return null;
    if (wildcard) return '*';
    return allowed.has(origin) ? origin : null;
  };

  const isPreflight = (req: Req): boolean =>
    req.method === 'OPTIONS' &&
    headerOf(req, 'origin') !== undefined &&
    headerOf(req, 'access-control-request-method') !== undefined;

  function decorate(req: Req, res: Res): void {
    for (const [name, value] of fixed) res.setHeader(name, value);
    if (hstsValue !== null && req.secure === true) {
      res.setHeader('Strict-Transport-Security', hstsValue);
    }
    if (h.hideServer && typeof res.removeHeader === 'function') {
      res.removeHeader('X-Powered-By');
      res.removeHeader('Server');
    }
    if (!corsOn) return;
    // The answer depends on who asks, so a shared cache must not replay it to another origin.
    addVary(res, 'Origin');
    const origin = originFor(req);
    if (origin === null) return;
    res.setHeader('Access-Control-Allow-Origin', origin);
    if (credentials) res.setHeader('Access-Control-Allow-Credentials', 'true');
    if (exposed) res.setHeader('Access-Control-Expose-Headers', exposed);
  }

  const limit = options.maxBodyBytes;

  function bodyBytes(req: Req): number {
    const declared = headerOf(req, 'content-length');
    if (declared !== undefined) {
      const n = Number(declared);
      return Number.isFinite(n) ? n : 0;
    }
    const raw = (req as { rawBody?: unknown }).rawBody;
    if (raw && typeof (raw as { length?: unknown }).length === 'number') {
      return (raw as { length: number }).length;
    }
    const body = (req as { body?: unknown }).body;
    if (typeof body === 'string') return Buffer.byteLength(body);
    if (Buffer.isBuffer(body)) return body.length;
    return 0;
  }

  function middleware(req: Req, res: Res, next: () => void): void {
    decorate(req, res);

    if (corsOn && isPreflight(req)) {
      // Answered here, never counted or authenticated: a preflight carries no credentials. An
      // origin that is not listed gets the same 204 without any CORS header, which is the
      // refusal the browser acts on.
      if (originFor(req) !== null) {
        for (const [name, value] of preflight) res.setHeader(name, value);
        addVary(res, 'Access-Control-Request-Method', 'Access-Control-Request-Headers');
      }
      res.status(204).end();
      return;
    }

    if (limit !== null && bodyBytes(req) > limit) {
      const type = headerOf(req, 'content-type') ?? '';
      // Uploads are governed by the server's own upload limit, as MoroJS's bodySize does.
      if (!/^\s*multipart\/form-data\s*(;|$)/i.test(type)) {
        res.status(413).json({
          success: false,
          error: 'Request body too large',
          code: 'payload_too_large',
        });
        return;
      }
    }
    next();
  }

  return { decorate, middleware };
}
