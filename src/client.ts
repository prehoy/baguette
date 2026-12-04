// Browser-safe client for the `ws: { auth: true }` topic socket. No Bun or Node
// imports: only WebSocket, URL and timers.

export interface ConnectOptions {
  /** Fetch a single-use ticket (`POST /api/ws/ticket`) for Bearer clients. Omit to use the cookie. */
  ticket?: () => Promise<string>;
  /** No frame for this long means the socket is dead: drop it and reconnect (default 30000 ms). */
  deadAfterMs?: number;
  /** A server error frame: a refused/unknown topic (`forbidden`), `rate_limited`, `too_many_topics`, … */
  onError?: (topic: string | undefined, code: string) => void;
}

export interface Connection {
  /** Receive `data` of every message on `topic`. Returns the unsubscribe function. */
  subscribe(topic: string, onMessage: (data: unknown) => void): () => void;
  /** Called after every reconnect: refetch, since messages during the gap are lost. */
  onResync(cb: () => void): () => void;
  close(): void;
}

/** Open the topic socket. `url` may be relative (`/api/ws`) in a browser. */
export function connect(url: string, opts: ConnectOptions = {}): Connection {
  const page = (globalThis as { location?: { href: string } }).location; // undefined outside a browser
  const base = new URL(url, page?.href);
  if (base.protocol === "http:" || base.protocol === "https:") base.protocol = base.protocol.replace("http", "ws");
  const deadAfter = opts.deadAfterMs ?? 30_000;
  const handlers = new Map<string, Set<(data: unknown) => void>>();
  const resync = new Set<() => void>();
  let ws: WebSocket | undefined;
  let closed = false;
  let everOpened = false;
  let attempt = 0;
  let resyncDue = false; // set on reconnect, fired once every re-sub is acked
  const pending = new Set<string>(); // re-subs sent on this socket, not yet acked
  const settle = (topic: string | undefined) => {
    if (topic) pending.delete(topic);
    if (!resyncDue || pending.size > 0) return;
    resyncDue = false;
    for (const cb of resync) cb();
  };
  let silence: ReturnType<typeof setTimeout> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const send = (m: object) => {
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  };
  const arm = () => {
    clearTimeout(silence);
    silence = setTimeout(drop, deadAfter);
  };

  // Forget the current socket (if any) and schedule a reconnect with capped backoff.
  function drop() {
    clearTimeout(silence);
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
      ws = undefined;
    }
    if (closed) return;
    const delay = Math.min(30_000, 500 * 2 ** attempt++) * (0.5 + Math.random() / 2);
    retry = setTimeout(open, delay);
  }

  async function open() {
    const u = new URL(base);
    if (opts.ticket) {
      try {
        u.searchParams.set("ticket", await opts.ticket());
      } catch {
        return drop();
      }
    }
    if (closed) return;
    const s = (ws = new WebSocket(u));
    s.onopen = () => {
      attempt = 0;
      arm();
      pending.clear();
      for (const topic of handlers.keys()) {
        pending.add(topic);
        send({ op: "sub", topic });
      }
      // Resync only once the server holds every subscription again, so anything
      // published from here on is either delivered or covered by the refetch.
      if (everOpened) resyncDue = true;
      everOpened = true;
      settle(undefined);
    };
    s.onmessage = (e) => {
      arm();
      let m: { op?: string; topic?: string; data?: unknown; code?: unknown };
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      if (m.op === "ping") send({ op: "pong" });
      else if (m.op === "msg" && m.topic) for (const cb of handlers.get(m.topic) ?? []) cb(m.data);
      else if (m.op === "subscribed") settle(m.topic);
      else if (m.op === "error") {
        opts.onError?.(m.topic, String(m.code));
        settle(m.topic);
      }
    };
    s.onclose = drop; // an error is always followed by close
  }

  void open();

  return {
    subscribe(topic, onMessage) {
      let set = handlers.get(topic);
      if (!set) {
        handlers.set(topic, (set = new Set()));
        send({ op: "sub", topic });
      }
      set.add(onMessage);
      return () => {
        if (!set.delete(onMessage) || set.size > 0 || handlers.get(topic) !== set) return;
        handlers.delete(topic);
        send({ op: "unsub", topic });
        settle(topic);
      };
    },
    onResync(cb) {
      resync.add(cb);
      return () => void resync.delete(cb);
    },
    close() {
      closed = true;
      clearTimeout(retry);
      drop();
    },
  };
}
