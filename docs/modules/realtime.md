# realtime module

> Live/collaborative features you own — a socket.io WebSocket namespace with presence tracking, room join/leave, and message broadcast. Works out of the box single-instance (in-memory presence) with zero external infrastructure, and scales horizontally with a Redis adapter.

```bash
npx morojs-stacks add realtime      # or: morojs-cli add realtime
```

`add` copies the module into `src/modules/realtime/`, adds `socket.io` to your
deps, appends the `REALTIME_NAMESPACE` env key, and wires `registerRealtime(app)`
into `src/index.ts`.

> **You must enable WebSockets on the app.** Create it with
> `createApp({ websocket: {} })` — socket.io is auto-detected by MoroJS, and the
> namespace needs the WebSocket transport. The module detects a missing transport
> and **warns loudly** (it registers anyway, but `app.websocket(...)` would throw
> at `listen()`); it cannot enable WebSockets for you, since `createApp` options
> can't be changed after the fact.

## What you get

`registerRealtime(app)` registers a socket.io namespace (`REALTIME_NAMESPACE`,
default `/realtime`) with four acked events. Each handler returns a value MoroJS
emits back to the calling socket as the ack:

| Client emits | Ack | Server also pushes |
|---|---|---|
| `join` `{ room }` | `{ joined, members }` | `presence` `{ room, members }` to the rest of the room |
| `leave` `{ room }` | `{ left, members }` | `presence` `{ room, members }` to the rest of the room |
| `message` `{ room, body }` | `{ delivered }` | `message` `{ from, body }` to everyone else in the room |
| `presence` `{ room }` | `{ room, members }` | — (reads the current members) |

```ts
import { io } from 'socket.io-client';

const socket = io('http://localhost:3000/realtime');
socket.emit('join', { room: 'lobby' }, ack => console.log(ack));    // { joined: 'lobby', members }
socket.on('presence', p => console.log(p));                         // { room, members }
socket.on('message', m => console.log(m));                          // { from, body }
socket.emit('message', { room: 'lobby', body: 'hello!' });         // ack: { delivered: true }
socket.emit('leave', { room: 'lobby' }, ack => console.log(ack));   // { left: 'lobby', members }
```

Presence is tracked in an in-memory registry (`roomId → set of socket ids`),
single-instance and module-level.

## Wiring

`add` inserts this into `src/index.ts` for you. The app **must** be created with
WebSockets enabled:

```ts
import { createApp } from '@morojs/moro';
import { registerRealtime } from './modules/realtime/index.js';

const app = await createApp({ websocket: {} });   // REQUIRED — socket.io is auto-detected

registerRealtime(app);
```

Override the namespace per registration (or via `REALTIME_NAMESPACE`):

```ts
registerRealtime(app, { namespace: '/live' });
```

## Options

`registerRealtime(app, options)` overrides are layered on top of the env-driven
defaults (`realtimeConfig` in `config.ts`). All optional.

| Option | Env | Default | Description |
|---|---|---|---|
| `namespace` | `REALTIME_NAMESPACE` | `/realtime` | WebSocket namespace the realtime handlers mount on. |
| `redisUrl` | `REDIS_URL` | `undefined` | Optional Redis connection URL for multi-instance horizontal scale. When set, the module logs a heads-up to pass a redis adapter to `createApp({ websocket: { adapter } })`. Presence/rooms run in-memory (single-instance) by default. |

Config getters are lazy, so a changed env var is reflected the next time it's read.

## Env

| Key | Default | Purpose |
|---|---|---|
| `REALTIME_NAMESPACE` | `/realtime` | WebSocket namespace the handlers mount on. |

The manifest seeds `REALTIME_NAMESPACE`. `REDIS_URL` is also read when present (for
multi-instance scale — see Production notes).

## Files (all yours to edit)

```
src/modules/realtime/
  config.ts   # realtimeConfig (namespace, redisUrl) + RealtimeOptions
  index.ts    # registerRealtime(app, options?) — registers the namespace + presence/room/message handlers
```

## Production notes

- **WebSockets must be enabled**: create the app with `createApp({ websocket: {} })`. The module warns if the transport is missing but cannot enable it — without it, `app.websocket(...)` throws at `listen()`.
- **Single-instance by default**: presence and room fan-out live in an in-memory `Map`, so they work immediately with zero infra but are per-process. State doesn't survive a restart and isn't shared across instances.
- **Scale horizontally with Redis**: to fan rooms/broadcasts across every node, (a) `npm install ioredis`, (b) set `REDIS_URL`, (c) build a socket.io redis adapter and pass it to `createApp({ websocket: { adapter } })`. socket.io then shares presence via Redis instead of the per-process `Map`. A configured-but-missing `ioredis` is handled gracefully (it runs single-instance).
- **Own the handlers**: the `join` / `leave` / `message` / `presence` handlers in `index.ts` are yours — extend them with auth checks, payload validation, persistence, or your own events.
