# Security headers & CORS

The response headers and cross-origin rules an API should have, as one module with options. Installing it adds sensible security headers to every API response; CORS stays off until you list the origins that may call the API from a browser.

```
morojs-stacks add security
```

It needs nothing else (`requires: []`) and has no tables, routes, pages or env keys. It runs in the `api` process.

## Options

Set them in `apps/api/src/stack.config.ts`. Every field has a default; the defaults suit a JSON API behind a same-origin web app.

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    security: {
      headers: {
        contentTypeOptions: 'nosniff', // or false
        referrerPolicy: 'no-referrer', // any value, or false
        frameOptions: 'DENY', // 'DENY' | 'SAMEORIGIN' | false
        crossOriginResourcePolicy: 'same-origin', // 'same-site' | 'cross-origin' | false
        contentSecurityPolicy:
          "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
        strictTransportSecurity: {
          maxAgeSeconds: 31536000,
          includeSubDomains: false,
          preload: false,
        }, // or false
        hideServer: true,
      },
      // A separate marketing site or a mobile web view that calls the API from the browser:
      cors: {
        origins: ['https://www.example.com'],
        credentials: true,
        methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'],
        allowedHeaders: ['Content-Type', 'Authorization'],
        exposedHeaders: [
          'RateLimit-Limit',
          'RateLimit-Remaining',
          'RateLimit-Reset',
          'Retry-After',
        ],
        maxAgeSeconds: 600,
      },
      maxBodyBytes: 1_048_576, // null (default) leaves it to the server's own limit
    },
  },
});
```

### Headers

Sent on every response the API makes: data, errors, `404`, health routes, and a `429` from the `rate-limit` module.

| Option                      | Default                                                                           | Header                                                                                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `contentTypeOptions`        | `'nosniff'`                                                                       | `X-Content-Type-Options`                                                                                                                                                                                             |
| `referrerPolicy`            | `'no-referrer'`                                                                   | `Referrer-Policy`                                                                                                                                                                                                    |
| `frameOptions`              | `'DENY'`                                                                          | `X-Frame-Options`                                                                                                                                                                                                    |
| `crossOriginResourcePolicy` | `'same-origin'`                                                                   | `Cross-Origin-Resource-Policy`                                                                                                                                                                                       |
| `contentSecurityPolicy`     | `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'` | `Content-Security-Policy` (JSON needs no sources, and `frame-ancestors 'none'` matches `X-Frame-Options: DENY`; if you change `frameOptions` to `SAMEORIGIN`, change the policy's `frame-ancestors` to `'self'` too) |
| `strictTransportSecurity`   | `{ maxAgeSeconds: 31536000, includeSubDomains: false, preload: false }`           | `Strict-Transport-Security`, **only** when the request arrived over HTTPS as the framework sees it, and never when `NODE_ENV` is `development`                                                                       |
| `hideServer`                | `true`                                                                            | removes `Server` and `X-Powered-By`                                                                                                                                                                                  |

Each header option takes `false` to turn that header off. A header a route sets itself replaces the default for that response.

**HTTPS and `TRUST_PROXY`.** TLS ends at the ingress, so the API sees plain HTTP plus an `X-Forwarded-Proto: https` header. The framework believes that header only from the proxies named in `TRUST_PROXY` (set it to `1` behind one ingress). Without `TRUST_PROXY`, no forwarded header is trusted and no `Strict-Transport-Security` is sent. `preload: true` is a commitment to every subdomain; read https://hstspreload.org before setting it.

**Cross-Origin-Resource-Policy** `same-origin` stops other sites embedding your API's responses as images or scripts. It does not affect `fetch` calls that CORS allows. Use `'same-site'` or `'cross-origin'` for responses meant to be embedded.

### CORS

`cors.origins` is empty by default and then **no CORS header is sent at all**: the generated web app calls the API on its own origin (through the ingress or the Next.js rewrite), so browsers need none. When you list origins:

- Each entry is an **exact origin**: scheme, host and optional port, no path and no trailing slash (`https://www.example.com`, `https://app.example.com:8443`). Anything else stops boot with a message naming the entry.
- A request whose `Origin` is listed gets `Access-Control-Allow-Origin` with that origin, plus `Access-Control-Allow-Credentials: true` (see `credentials`) and `Access-Control-Expose-Headers` when `exposedHeaders` is set. A request from any other origin, or with no `Origin`, gets no `Access-Control-*` header.
- `Vary: Origin` is on every response while CORS is on, so a shared cache never replays one origin's answer to another.
- A **preflight** (`OPTIONS` with `Origin` and `Access-Control-Request-Method`) is answered here with `204`. A listed origin gets `Access-Control-Allow-Methods`, `Access-Control-Allow-Headers` and `Access-Control-Max-Age`; an origin that is not listed gets the `204` without any CORS header, which is the refusal browsers act on. Preflights are not counted by `rate-limit` and need no sign-in.
- `credentials` defaults to `true` when origins are listed (the web app uses cookie sessions). It is never sent together with a wildcard: **`origins: ['*']` stops boot unless `credentials: false` is set**, and then answers `Access-Control-Allow-Origin: *`. A wildcard cannot be listed with other origins.

| Option           | Default                               |
| ---------------- | ------------------------------------- |
| `origins`        | `[]` (CORS off)                       |
| `credentials`    | `true` when `origins` is not empty    |
| `methods`        | `GET, HEAD, POST, PUT, PATCH, DELETE` |
| `allowedHeaders` | `Content-Type, Authorization`         |
| `exposedHeaders` | `[]`                                  |
| `maxAgeSeconds`  | `600` (0 to 86400)                    |

Cookies on a cross-site request also depend on the session cookie's `SameSite` setting, which belongs to the `auth` module; a browser client on a different site needs a cookie that allows it, or a bearer token.

### Body size

`maxBodyBytes` refuses a request body larger than that many bytes with `413` and the error envelope (`code: 'payload_too_large'`). It is `null` by default, which leaves the server's own limit (`server.bodySizeLimit`, 10 MB). It judges `Content-Length`, or what arrived for a chunked body, **after** the server has received the body, so it is an application limit, not protection of memory: a cap on what the server accepts at all is `server.bodySizeLimit` in the `moro` options of `createStack` in `apps/api/src/api.ts`. `multipart/form-data` uploads are left to the server's upload limit (`server.maxUploadSize`).

## What it does not cover

The Next.js web app's own pages are not behind this module: their headers are set by Next.js, in `apps/web/next.config.mjs`. That file is the project's own, so this module never edits it. A reasonable starting point, using Next.js's `headers()` option (add the function to the config object that file already exports):

```js
// apps/web/next.config.mjs (your file): add to the existing config object
const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
];

const config = {
  // ...what is already there
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};
```

A `Content-Security-Policy` for the pages needs to know your scripts and styles (Next.js inlines some), so it is not part of this snippet; see the Next.js guide on Content Security Policy. Behind the ingress `/api/*` goes to the API, so API responses carry this module's headers and everything else carries Next.js's.

## Why not MoroJS's `middleware.helmet` and `middleware.cors`

Both were checked on the native engine. `helmet` does run on every response, `404` and errors included, but it sends `Strict-Transport-Security` on every request, including plain HTTP and development, has no per-request condition and no `Cross-Origin-Resource-Policy`, and its default policy is `default-src 'self'`, which is looser than an API needs. `cors` is a hook that answers preflights itself; given a wildcard with credentials it only logs a warning on the first request and turns credentials off, where this module refuses to boot. This module sets the headers with a few lines of `(req, res, next)` middleware instead. `middleware.bodySize` works on the engine but answers `413` without the kit's `code`, so the limit is checked here with the same rule (including the multipart exemption).

## Limits

- API responses only (see above for the web app).
- This module's middleware is registered to run first (`ctx.middleware(fn, { first: true })`), ahead of every other module's, so a response another module answers early, such as the `rate-limit` module's `429`, carries the same headers and CORS answer. Other modules' `first` middleware keep their registration order relative to this one.
- No tables, env keys or permissions.
