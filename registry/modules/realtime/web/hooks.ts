'use client';
// Live events for a page. One socket is shared by every component on the page: it opens when the
// first component subscribes, joins a room while any mounted component listens to it, and closes
// shortly after the last one unmounts. The socket is never opened on the server or for a visitor
// who is signed out.
import { io, type MoroSocket } from '@morojs/client';
import { useSession } from '@morojs/stacks/web/react';
import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react';

/** `closed` is both "no socket" and "down, retrying in the background". */
export type RealtimeStatus = 'connecting' | 'open' | 'closed';

export interface RealtimeConfig {
  /**
   * Where the socket connects. The default is the page's own origin at `/api/realtime`, which the
   * web server forwards to the api in development and the ingress routes in production. Set it
   * (here, or with NEXT_PUBLIC_REALTIME_URL at build time) only when WebSockets must go to another
   * origin; the session cookie then has to be sent to that origin too.
   */
  url?: string;
}

/** What the server pushes: a message for a room the socket has joined. */
interface RoomMessage {
  room: string;
  event: string;
  data: unknown;
}

type Listener = (data: unknown) => void;

const DEFAULT_PATH = '/api/realtime';
/** Rooms are left, and the socket closed, this long after the last subscriber goes. A page change
 * (or React remounting an effect in development) usually brings one straight back. */
const CLOSE_GRACE_MS = 1000;

class Connection {
  private socket: MoroSocket | undefined;
  private socketUser: string | null = null;
  private status: RealtimeStatus = 'closed';
  private config: RealtimeConfig = {};
  private closeTimer: ReturnType<typeof setTimeout> | undefined;
  /** room -> event -> listeners */
  private readonly rooms = new Map<string, Map<string, Set<Listener>>>();
  /** Rooms with no listener whose leave has not been sent yet. */
  private readonly pendingLeaves = new Set<string>();
  private readonly watchers = new Set<() => void>();

  configure(config: RealtimeConfig): void {
    this.config = { ...this.config, ...config };
  }

  readonly getStatus = (): RealtimeStatus => this.status;

  readonly watch = (watcher: () => void): (() => void) => {
    this.watchers.add(watcher);
    return () => void this.watchers.delete(watcher);
  };

  /** Registers a listener for one room and event; returns what removes it. */
  subscribe(user: string, room: string, event: string, listener: Listener): () => void {
    // A socket belongs to the person who opened it: a different person gets a new one.
    if (this.socket && this.socketUser !== user) this.teardown();
    clearTimeout(this.closeTimer);

    let events = this.rooms.get(room);
    const firstForRoom = !events;
    if (!events) this.rooms.set(room, (events = new Map()));
    let listeners = events.get(event);
    if (!listeners) events.set(event, (listeners = new Set()));
    // A set would merge two subscriptions made with one function; each gets its own wrapper.
    const mine: Listener = data => listener(data);
    listeners.add(mine);

    // Wanted again before its leave went out: the server still has it joined.
    const kept = this.pendingLeaves.delete(room);
    if (!this.socket) this.open(user);
    else if (firstForRoom && !kept && this.socket.connected) this.socket.emit('join', { room });

    return () => {
      const held = this.rooms.get(room)?.get(event);
      if (!held?.delete(mine)) return;
      if (held.size === 0) this.rooms.get(room)!.delete(event);
      if (this.rooms.get(room)!.size === 0) {
        this.rooms.delete(room);
        // Not at once: a page change unmounts the old listeners and mounts the new ones in one
        // commit, so a room the next page also uses is left only if nobody took it back by then.
        this.pendingLeaves.add(room);
        setTimeout(() => {
          if (this.pendingLeaves.delete(room) && this.socket?.connected) {
            this.socket.emit('leave', { room });
          }
        }, 0);
      }
      if (this.rooms.size === 0) {
        clearTimeout(this.closeTimer);
        this.closeTimer = setTimeout(() => {
          if (this.rooms.size === 0) this.teardown();
        }, CLOSE_GRACE_MS);
      }
    };
  }

  private url(): string {
    return this.config.url ?? process.env.NEXT_PUBLIC_REALTIME_URL ?? DEFAULT_PATH;
  }

  private open(user: string): void {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
    // A new instance every time: a closed socket object is never reused.
    const socket = io(this.url(), { reconnectionDelay: 500, reconnectionDelayMax: 10_000 });
    this.socket = socket;
    this.socketUser = user;
    this.setStatus('connecting');

    // Events of a socket that has been replaced or closed are ignored.
    const current = () => this.socket === socket;
    socket.on('connect', () => {
      if (!current()) return;
      // Runs after every reconnect too, so rooms come back without anyone asking.
      for (const room of this.rooms.keys()) socket.emit('join', { room });
      this.setStatus('open');
    });
    socket.on('disconnect', () => current() && this.setStatus('closed'));
    socket.on('connect_error', () => current() && this.setStatus('closed'));
    socket.on('message', (message: RoomMessage) => {
      if (!current()) return;
      const listeners = this.rooms.get(message?.room)?.get(message?.event);
      if (!listeners) return;
      for (const listener of [...listeners]) {
        try {
          listener(message.data);
        } catch (error) {
          // One component's bug must not stop the others from hearing the event.
          console.error('[realtime] a handler threw', error);
        }
      }
    });
  }

  private teardown(): void {
    clearTimeout(this.closeTimer);
    const socket = this.socket;
    this.pendingLeaves.clear();
    this.socket = undefined;
    this.socketUser = null;
    socket?.close();
    this.setStatus('closed');
  }

  private setStatus(status: RealtimeStatus): void {
    if (status === this.status) return;
    this.status = status;
    for (const watcher of [...this.watchers]) watcher();
  }
}

// Kept on globalThis so two bundled copies of this file still share one socket.
const KEY = Symbol.for('@modules/realtime-web/connection');
type Holder = { [KEY]?: Connection };
const connection = (): Connection => ((globalThis as Holder)[KEY] ??= new Connection());

/** Sets where the socket connects; call it before the first `useRealtime`. */
export function configureRealtime(config: RealtimeConfig): void {
  connection().configure(config);
}

/**
 * Calls `handler` with the data of every `event` published to `room` while this component is
 * mounted. Pass a null `room` to listen to nothing yet (for example before an id is known).
 * The handler may change on every render without re-subscribing.
 */
export function useRealtime<T = unknown>(
  room: string | null | undefined,
  event: string,
  handler: (data: T) => void
): void {
  const user = useSession().user?.id ?? null;
  const latest = useRef(handler);
  useEffect(() => {
    latest.current = handler;
  });
  const stable = useCallback((data: unknown) => latest.current(data as T), []);
  useEffect(() => {
    // Signed out: no socket at all.
    if (!user || !room) return;
    return connection().subscribe(user, room, event, stable);
  }, [user, room, event, stable]);
}

/** Whether the shared socket is connected. Always `closed` for a visitor who is signed out. */
export function useRealtimeStatus(): RealtimeStatus {
  const user = useSession().user?.id ?? null;
  const status = useSyncExternalStore(
    connection().watch,
    connection().getStatus,
    // Server rendering and hydration: no socket exists yet.
    () => 'connecting' as RealtimeStatus
  );
  return user ? status : 'closed';
}
