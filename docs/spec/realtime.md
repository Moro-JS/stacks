# Realtime

The `realtime` module pushes events from the server to browsers over WebSockets. Any module publishes to a named room; the realtime module delivers to every socket in that room, on every replica.

## Publishing

```ts
await ctx.use('realtime').publish(`org:${orgId}`, 'invoice.paid', { invoiceId });
```

`publish` works from any process. From a worker, or from an api pod that does not hold the socket, the message travels through the `pubsub` capability to the pods that do.

## Rooms

A room is a string, `<prefix>:<rest>`. Nobody can join a room that has not been defined, and each definition says who may join.

| Room | Who may join | Defined by |
|---|---|---|
| `user:<userId>` | that user | realtime |
| `org:<orgId>` | members of the organisation | realtime, when tenancy is installed |
| `<module>:<anything>` | whatever that module decides | the module, with `defineRoom` |

```ts
ctx.use('realtime').defineRoom('chat', async (who, room) => service.canRead(ctx.db, who.user.id, room));
```

A module can only define rooms under its own name. Publishing needs no permission: only server code can publish, and it is trusted.

## Connecting

The socket endpoint is `/api/realtime`. The handshake is authenticated with the same session as any request: the browser sends its cookie, and other clients send their bearer token. A connection without a valid session is refused at the upgrade with HTTP 401, so the socket never opens.

After connecting, the client asks to join rooms. Each request is checked against the room's definition, and a refused join does not reveal whether the room exists.

Membership does not stay valid for ever. Every `REALTIME_RECHECK_SECONDS` (default 300) the module re-checks each socket's session and each room it has joined. A membership that no longer passes is removed and the client is told with a `left` message; a socket whose session has ended is closed. Someone removed from an organisation therefore stops receiving its events within that interval.

The browser connects to the web app's own origin by default. The Next.js rewrite passes WebSocket upgrades through to the api, in development and in the production server, and behind an ingress `/api/realtime` is routed directly. A project whose sockets must go to another origin sets `NEXT_PUBLIC_REALTIME_URL`; the session cookie has to reach that origin too.

```ts
import { useRealtime } from '@modules/realtime-web/hooks';

useRealtime(`org:${orgId}`, 'invoice.paid', (data) => { … });
```

The hook shares one socket per page, joins the room while a component using it is mounted, reconnects with backoff, and re-joins its rooms after a reconnect.

## Delivery

- At most once. An event published while a client is disconnected is not replayed. Realtime is for refreshing what a user is looking at; anything that must not be missed belongs in the database, with the event telling the client to re-read it.
- A message is JSON, at most 64 KB.
- Order is preserved per room from one publisher.

## Scaling

| Setup | Behaviour |
|---|---|
| one api replica, no `pubsub` provider | works; sockets and publishers are in one process |
| several replicas, or publishing from the worker, no `pubsub` provider | messages reach only sockets on the publishing pod; `doctor --replicas` fails this |
| `pubsub` provider installed (`pubsub-redis`) | every publish goes through it; each pod delivers to its own sockets |

The module can run inside the api pods or as its own `realtime` unit that scales on open connections. As its own unit, the ingress sends `/api/realtime` to it.

## What it needs from other modules

- `identity`, including `authenticate(headers)`, to identify a handshake.
- `tenant.roleIn(userId, orgId)` for `org:` rooms, when tenancy is installed.
- `pubsub`, optionally.
