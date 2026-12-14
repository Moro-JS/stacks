# Rate limiting

Request limits for the whole API, counted in the shared cache so they hold when the API runs on several replicas. Installing it is enough: every API request is counted per client address, 300 requests per minute, and a caller over the limit gets a `429` with a `Retry-After` header.

```
morojs-stacks add rate-limit
```

It needs a `cache` provider (`cache-memory` or `cache-redis`, version 1.1.0 or later, because the counters use the cache's atomic `increment`). It has no tables, no pages and no routes.

## One replica or several

The counters live in whatever cache provider the project uses.

- With **`cache-redis`** every replica counts into the same numbers, so the limit is the limit however many replicas run.
- With **`cache-memory`** the limit is **per process**: each replica has its own counters, so with three replicas a caller can make three times the configured number of requests. That is fine on a laptop and for a single-replica install. A project with more than one replica must use the Redis cache. (`doctor --replicas` reports this combination.)

A cache failure never takes the API down by itself; see `onStoreError`.

## Options

Set them in `apps/api/src/stack.config.ts`. Every field has a default.

```ts
import { defineStackConfig } from '@morojs/stacks/kit';
import type { ModuleOptions } from './modules.gen.js';

export const config = defineStackConfig<ModuleOptions>({
  modules: {
    'rate-limit': {
      // Everything no rule matches: 300 requests per 60 seconds.
      default: { max: 300, windowSeconds: 60 },
      // Checked in order; the first rule that matches the path (and the method, when given) wins.
      rules: [
        { path: '/api/orders/export', max: 5, windowSeconds: 3600 },
        { path: '/api/orders', methods: ['POST'], max: 30, windowSeconds: 60, by: 'user' },
      ],
      // Path prefixes that are never limited (this list replaces the default one).
      exempt: ['/health', '/api/health', '/api/auth', '/api/webhooks'],
      // Who a counter belongs to: 'address' (default), 'user' or 'address-and-user'.
      by: 'address',
      // What to do when the cache cannot be reached: 'allow' (default) or 'deny'.
      onStoreError: 'allow',
    },
  },
});
```

| Option         | Default                                   | Meaning                                                                                                                                                                                                                                                                                                                                                                    |
| -------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `default`      | `{ max: 300, windowSeconds: 60 }`         | The limit for every request no rule matches.                                                                                                                                                                                                                                                                                                                               |
| `rules`        | `[]`                                      | `{ path, methods?, max, windowSeconds, by? }`. `path` is a prefix that matches whole segments (`/api/order` does not match `/api/orders`). `methods` limits the rule to those methods. `by` overrides the module-wide mode for this rule. The first matching rule wins, so put the narrow ones first. No rules ship by default: sign-in already limits itself (see below). |
| `exempt`       | `['/health', '/api/health', '/api/auth']` | Prefixes never limited and never given limit headers. Giving the option replaces the list, so repeat the defaults you still want. A path with `%`, `..`, `.` or an empty segment is never treated as exempt.                                                                                                                                                               |
| `by`           | `'address'`                               | `'address'`: one counter per client address. `'user'`: one per signed-in user, and per address for callers who are not signed in. `'address-and-user'`: a request must be within both its address's counter and its user's counter.                                                                                                                                        |
| `onStoreError` | `'allow'`                                 | `'allow'` lets the request through when the cache fails and logs one warning per minute. `'deny'` answers `503` with `code: 'rate_limit_unavailable'`. Exempt paths are unaffected.                                                                                                                                                                                        |

Validation happens at boot: a zero or fractional limit, a window outside 1 to 86400 seconds, a path that does not start with `/` or an unknown method stops the process with a message naming the option.

## What is counted

- **Fixed windows.** The window a request falls in is `floor(now / windowSeconds)`, and the counter key is `rate-limit:<rule>:<a|u>:<address or user id>:<window number>` (under the cache provider's own prefix, `CACHE_PREFIX` on Redis). The counter is created with a TTL a second past the end of its window, so the cache forgets it by itself. Because the window number is in the key, replicas agree on the window from the wall clock; clocks that are seconds apart move a request into the neighbouring window, nothing more.
- A fixed window allows a burst of up to twice `max` across a window boundary. If that matters for a route, make its limit smaller or its window shorter.
- **Every response counts**, including `404` and errors, because the limit protects the server rather than rewarding good requests.
- A CORS preflight (`OPTIONS` with `Access-Control-Request-Method`) is not counted.

### The client address

The address is `req.ip`, which MoroJS works out from the connection and the `TRUST_PROXY` setting (the same value the kit hands to the framework, and the one the sign-in limiter reads). Set `TRUST_PROXY` to the number of proxies in front of the API (`1` behind one ingress) or the proxies' address ranges; with it unset the connection's own address is used and a forwarded header is never believed. The module reads no forwarded header itself, so a client cannot choose its own bucket. IPv4-mapped IPv6 addresses count as the IPv4 address, and IPv6 addresses count by their /64, because one subscriber holds a whole /64 and could otherwise rotate through it. A request with no usable address shares one bucket.

If `TRUST_PROXY` is not set behind an ingress, every caller shares the ingress's address and one noisy client limits everyone. `doctor --replicas` reports it when the chart's `trustProxy` value is blank. After deploying, call the API from two different networks and confirm `RateLimit-Remaining` falls separately for each.

### Sign-in is exempt by default

`/api/auth` is exempt because the `auth` module's sign-in limiter already counts those endpoints: Better Auth keeps its own per-address, per-path counters in the database, with a much stricter limit on sign-in, sign-up and password reset (`AUTH_SENSITIVE_RATE_LIMIT_MAX`, `AUTH_RATE_LIMIT_MAX`). Counting them here as well would double-count every attempt, and the web app reads the session on almost every page, so a general limit on `/api/auth` would spend callers' quota on routine traffic. Remove `/api/auth` from `exempt` only if you want that extra cap on top.

### By user

`by: 'user'` needs an identity provider (the `auth` module). The user is read the way every route does, from the session the auth module attached to the request, so this module's middleware runs after it. With no identity provider installed, boot logs a warning and every request is counted by address.

## Responses

Every response to a limited request, allowed or not, carries

| Header                | Value                                         |
| --------------------- | --------------------------------------------- |
| `RateLimit-Limit`     | the rule's `max`                              |
| `RateLimit-Remaining` | requests left in this window (0 when refused) |
| `RateLimit-Reset`     | whole seconds until the window ends           |

When `by` is `'address-and-user'`, the headers describe the tighter of the two counters.

A refused request is `HTTP 429` with `Retry-After: <seconds>` and the kit's error envelope:

```json
{ "success": false, "error": "Too many requests. Try again in 12 seconds.", "code": "rate_limited" }
```

A browser on another origin can read these headers only if they are exposed: with the `security` module, add `exposedHeaders: ['RateLimit-Limit', 'RateLimit-Remaining', 'RateLimit-Reset', 'Retry-After']` to its `cors` option. When both modules are installed, a `429` carries the security headers and the CORS answer too.

## Why not MoroJS's `middleware.rateLimit`

MoroJS's rate limiter (and the `rateLimit` option on a route) keeps its counters in a `Map` in the process's memory and accepts no external store, so with several replicas each one would count alone. This module counts in the shared cache instead.

## Limits

- Process-local with `cache-memory`, as above.
- Fixed windows, not sliding ones (see the burst note).
- It limits requests to the API process only; the Next.js web app's own pages are not counted.
- No env keys, no permissions, no tables.
