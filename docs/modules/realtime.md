# realtime module

> Live/collaborative features you own — a socket.io WebSocket namespace with presence tracking, room join/leave, and message broadcast. Works out of the box single-instance (in-memory presence) with zero external infrastructure, and scales horizontally with a Redis adapter.

> **Adding this module changes the server the whole app runs on.** The module
> uses the Socket.IO adapter, and an app created with that adapter runs on the
> Node.js HTTP server instead of the native engine. That holds for every HTTP
> route of the app, not only the WebSocket traffic: all of the app's requests
> are served by the Node backend. To keep the app on the native engine, see
> [On the native engine instead](#on-the-native-engine-instead).

The start-up log names the server in use: `HTTP engine: node` for an app
created with the Socket.IO adapter, `HTTP engine: engine (@morojs/engine)` for
an app on the native engine. `app.engine.server` reports the same (`'node'` or
`'engine'`).

```bash
npx morojs-stacks add realtime      # or: morojs-cli add realtime
```

`add` copies the module into `src/modules/realtime/`, adds `socket.io` to your
deps, appends the `REALTIME_NAMESPACE` env key, wires `registerRealtime(app)`
into `src/index.ts`, and adds the `websocket` option the module needs to the
`createApp()` call there. Run your package manager's install and the app boots
and serves the namespace; there is nothing to edit by hand.

The namespace speaks the Socket.IO protocol, so `add` turns `createApp()` into
`createApp({ websocket: { adapter: new SocketIOAdapter() } })` and imports
`SocketIOAdapter` from `@morojs/moro`. The option has to be on `createApp` (it
cannot be set once the app exists; without it `listen()` fails).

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

`add` writes this into `src/index.ts` for you:

```ts
import { createApp, SocketIOAdapter } from '@morojs/moro';
import { registerRealtime } from './modules/realtime/index.js';

const app = await createApp({ websocket: { adapter: new SocketIOAdapter() } });

registerRealtime(app);
```

What `add` does with the `createApp()` call it finds:

| The entry has | `add` |
|---|---|
| `createApp()` | writes `createApp({ websocket: { adapter: new SocketIOAdapter() } })` |
| `createApp({ ... })` without a `websocket` key | adds the `websocket` key and keeps the other options |
| `createApp({ websocket: ... })` | leaves the call as it is and prints the option the module is built for |
| `createApp(options)`, a spread, or no `createApp()` call | leaves the entry as it is and prints the call to write |

Running `add realtime --force` again does not change an entry that already has
the option.

The module needs a listening server (`app.listen()`). A serverless entry
(`createAppEdge` / `createAppWorker` / `createAppLambda`) exports a request
handler and cannot serve it.

### On the native engine instead

If you would rather keep the app on the native engine, create it with
`createApp({ websocket: { enabled: true } })` (an entry that already says so is
left alone by `add`). The engine then serves the namespace itself, as plain
WebSocket at `ws://localhost:3000/realtime`, and the client side changes:

- A Socket.IO client cannot connect. Use a plain `WebSocket`.
- Every frame is a JSON envelope. Send `{ "event": "join", "data": { "room": "lobby" } }`;
  the handler's reply arrives as `{ "event": "join:response", "data": { ... } }`
  instead of an ack callback.
- The `presence` and `message` pushes reach every member of the room, the sender
  included.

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
| `redisUrl` | `REDIS_URL` | `undefined` | Optional Redis connection URL for multi-instance horizontal scale. When set, the module logs a heads-up to pass a Socket.IO redis adapter as `createApp({ websocket: { options: { adapter } } })`. Presence/rooms run in-memory (single-instance) by default. |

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

- **The whole app runs on the Node.js HTTP server**: see the note at the top of this page. The `websocket` option that selects the Socket.IO adapter is also what the module needs to start: if it is removed, the module warns at start-up and `listen()` fails.
- **Single-instance by default**: presence and room fan-out live in an in-memory `Map`, so they work immediately with zero infra but are per-process. State doesn't survive a restart and isn't shared across instances.
- **Scale horizontally with a Socket.IO adapter**: to fan rooms/broadcasts across every node, give Socket.IO an adapter that spans them (for example the one `@socket.io/redis-adapter` creates) as a Socket.IO server option: `createApp({ websocket: { adapter: new SocketIOAdapter(), options: { adapter } } })`. The presence `Map` stays per process: keep presence in a shared store as well if every node must list every member.
- **Own the handlers**: the `join` / `leave` / `message` / `presence` handlers in `index.ts` are yours — extend them with auth checks, payload validation, persistence, or your own events.
