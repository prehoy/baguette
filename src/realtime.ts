import { RedisClient } from "bun";
import type { OpenAPIHono } from "@hono/zod-openapi";
import type { Context } from "hono";
import type { WSContext } from "hono/ws";
import type { AuthResolver, BaguetteUser } from "./defineRoute";
import logger from "./logger";
import processError from "./processError";
import { defaultStore, parseWindow, rateLimit, type RateLimitStore } from "./rateLimit";
import { upgradeWebSocket } from "./websocket";

/*
 * Authenticated topic socket (opt-in via `ws: { auth: true }`). One socket, many
 * topics. Protocol (JSON text frames):
 *   client -> { op: "sub" | "unsub", topic }   { op: "pong" }
 *   server -> { op: "subscribed", topic }      { op: "msg", topic, data }
 *             { op: "error", topic?, code }    { op: "ping" }
 */

/** `"org/:orgId/chats"` -> `{ orgId: string }`. */
export type TopicParams<S extends string> = S extends `${string}:${infer P}/${infer Rest}`
  ? { [K in P]: string } & TopicParams<Rest>
  : S extends `${string}:${infer P}`
    ? { [K in P]: string }
    : {};

export interface TopicOptions<P> {
  /** Return true to let `user` subscribe. Runs on every `sub`; a throw counts as refused. */
  authorize: (user: BaguetteUser, params: P, c?: Context) => boolean | Promise<boolean>;
}

type TopicDef = { parts: string[]; authorize: TopicOptions<Record<string, string>>["authorize"] };
const topics: TopicDef[] = [];

/** Register a topic pattern (`:param` segments) and who may subscribe to it. */
export function defineTopic<S extends string>(pattern: S, opts: TopicOptions<TopicParams<S>>): void {
  topics.push({ parts: pattern.split("/"), authorize: opts.authorize as TopicDef["authorize"] });
}

function matchTopic(topic: string) {
  const parts = topic.split("/");
  for (const def of topics) {
    if (def.parts.length !== parts.length) continue;
    const params: Record<string, string> = {};
    const ok = def.parts.every((p, i) => {
      if (p.startsWith(":")) return parts[i] !== "" && ((params[p.slice(1)] = parts[i]), true);
      return p === parts[i];
    });
    if (ok) return { def, params };
  }
}

// --- fan-out -----------------------------------------------------------------

const CHANNEL = "baguette:ws";
type Sock = { send: (frame: string) => void };

// One hub per app with `ws.auth`. With `redis`, every publish goes through one
// Redis channel and each hub delivers what it hears to its own sockets.
class Hub {
  subs = new Map<string, Set<Sock>>();
  pub?: RedisClient;
  sub?: RedisClient;

  async start(redisUrl?: string) {
    if (!redisUrl) return;
    this.pub = new RedisClient(redisUrl);
    this.sub = new RedisClient(redisUrl);
    await this.sub.subscribe(CHANNEL, (frame) => {
      try {
        this.deliver(JSON.parse(frame).topic, frame);
      } catch (e) {
        logger.error({ message: "ws: bad frame on redis channel", error: processError(e) });
      }
    });
  }

  deliver(topic: string, frame: string) {
    for (const s of this.subs.get(topic) ?? []) s.send(frame);
  }

  add(topic: string, s: Sock) {
    let set = this.subs.get(topic);
    if (!set) this.subs.set(topic, (set = new Set()));
    set.add(s);
  }

  remove(topic: string, s: Sock) {
    const set = this.subs.get(topic);
    set?.delete(s);
    if (set?.size === 0) this.subs.delete(topic);
  }
}

const hubs = new Set<Hub>();

/**
 * Send `{ op: "msg", topic, data }` to every authorized subscriber of `topic`, on
 * every instance when `ws.redis` is set. Never throws: a failed publish is logged
 * (clients resync after a reconnect anyway).
 */
export async function publish(topic: string, data: unknown): Promise<void> {
  try {
    const frame = JSON.stringify({ op: "msg", topic, data });
    let viaRedis: Hub | undefined;
    for (const h of hubs) {
      if (h.pub) viaRedis ??= h;
      else h.deliver(topic, frame);
    }
    await viaRedis?.pub!.publish(CHANNEL, frame);
  } catch (e) {
    logger.error({ message: `ws: publish to ${topic} failed`, error: processError(e) });
  }
}

/** Test hook: drop every hub and close its Redis clients. */
export function _closeHubs() {
  for (const h of hubs) {
    h.pub?.close();
    h.sub?.close();
  }
  hubs.clear();
}

// --- tickets -----------------------------------------------------------------

// Same memory/Redis split as the rate-limit store.
interface TicketStore {
  put(ticket: string, value: string, ttlMs: number): Promise<void>;
  take(ticket: string): Promise<string | null>;
}

function memoryTickets(): TicketStore {
  const map = new Map<string, { value: string; expiresAt: number }>();
  return {
    async put(t, value, ttlMs) {
      map.set(t, { value, expiresAt: Date.now() + ttlMs });
      setTimeout(() => map.delete(t), ttlMs).unref?.();
    },
    async take(t) {
      const e = map.get(t);
      map.delete(t);
      return e && e.expiresAt > Date.now() ? e.value : null;
    },
  };
}

function redisTickets(client: RedisClient): TicketStore {
  return {
    async put(t, value, ttlMs) {
      await client.send("SET", [`baguette:wst:${t}`, value, "PX", String(ttlMs)]);
    },
    take: (t) => client.getdel(`baguette:wst:${t}`), // atomic: single use across replicas
  };
}

// --- the socket --------------------------------------------------------------

export interface TopicSocketOptions {
  /** Fan out through Redis/Dragonfly PUBLISH/SUBSCRIBE (and keep tickets there). Default: in-memory. */
  redis?: string;
  /** Most topics one socket may hold (default 100). */
  maxTopics?: number;
  /** Larger inbound frames close the socket with 1009 (default 4096 bytes). */
  maxMessageBytes?: number;
  /** Rate limit on `sub`, per socket (default 60 per minute). */
  subRateLimit?: { limit: number; window: number | string };
  /** Server ping interval; a socket that misses two pongs is closed (default 25000 ms). */
  pingMs?: number;
  /** Ticket lifetime (default 30000 ms). */
  ticketTtlMs?: number;
  /** Rate limit on `POST <path>/ticket`, per user (default 30 per minute). */
  ticketRateLimit?: { limit: number; window: number | string };
}

/**
 * Mount `GET <path>` (the topic socket; cookie auth via the app's resolver or
 * `?ticket=`) and `POST <path>/ticket` (auth required -> `{ ticket }`, single use).
 */
export async function mountTopicSocket(
  app: OpenAPIHono,
  o: TopicSocketOptions & { path: string; auth: AuthResolver; rateLimitStore?: RateLimitStore },
) {
  const hub = new Hub();
  await hub.start(o.redis);
  hubs.add(hub);
  const tickets = hub.pub ? redisTickets(hub.pub) : memoryTickets();
  const ticketTtlMs = o.ticketTtlMs ?? 30_000;

  app.post(
    `${o.path}/ticket`,
    async (c, next) => {
      const user = await o.auth(c);
      if (!user) return c.json({ error: "Unauthorized" }, 401);
      c.set("user", user);
      await next();
    },
    rateLimit(
      {
        ...(o.ticketRateLimit ?? { limit: 30, window: "1m" }),
        key: (c) => `ws:ticket:${Bun.hash(JSON.stringify(c.get("user"))).toString(36)}`,
      },
      o.rateLimitStore,
    ),
    async (c) => {
      const ticket = crypto.randomUUID();
      await tickets.put(ticket, JSON.stringify(c.get("user")), ticketTtlMs);
      return c.json({ ticket });
    },
  );

  app.get(
    o.path,
    async (c, next) => {
      const t = c.req.query("ticket");
      const stored = t ? await tickets.take(t) : null;
      const user: BaguetteUser | null | undefined = t ? stored && JSON.parse(stored) : await o.auth(c);
      if (!user) return c.json({ error: "Unauthorized" }, 401);
      c.set("user", user);
      await next();
    },
    upgradeWebSocket((c) => topicSocket(hub, c, o)),
  );
}

function topicSocket(hub: Hub, c: Context, o: TopicSocketOptions & { rateLimitStore?: RateLimitStore }) {
  const user = c.get("user");
  const id = crypto.randomUUID();
  const mine = new Set<string>();
  const maxTopics = o.maxTopics ?? 100;
  const maxBytes = o.maxMessageBytes ?? 4096;
  const rl = o.subRateLimit ?? { limit: 60, window: "1m" };
  const rlWindow = parseWindow(rl.window);
  const store = o.rateLimitStore ?? defaultStore();
  let ws: WSContext | undefined;
  let missed = 0;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  const sock: Sock = { send: (frame) => ws?.send(frame) };
  const reply = (m: object) => ws?.send(JSON.stringify(m));

  const handle = async (raw: unknown) => {
    if (typeof raw !== "string") return ws?.close(1003, "text frames only");
    if (Buffer.byteLength(raw) > maxBytes) return ws?.close(1009, "message too large");
    let msg: { op?: unknown; topic?: unknown };
    try {
      msg = JSON.parse(raw);
    } catch {
      return reply({ op: "error", code: "bad_request" });
    }
    if (msg?.op === "pong") return;
    const { op, topic } = msg ?? {};
    if ((op !== "sub" && op !== "unsub") || typeof topic !== "string" || !topic || topic.length > 256)
      return reply({ op: "error", topic, code: "bad_request" });
    if (op === "unsub") {
      mine.delete(topic);
      return hub.remove(topic, sock);
    }
    if (mine.has(topic)) return reply({ op: "subscribed", topic });
    const { count } = await store.hit(`ws:sub:${id}`, rlWindow);
    if (count > rl.limit) return reply({ op: "error", topic, code: "rate_limited" });
    const m = matchTopic(topic);
    let ok = false;
    try {
      ok = !!m && (await m.def.authorize(user, m.params, c)) === true;
    } catch (e) {
      logger.error({ message: `ws: authorize threw for ${topic}`, error: processError(e) });
    }
    if (closed) return;
    // Unknown and refused look the same, so topic names don't leak.
    if (!ok) return reply({ op: "error", topic, code: "forbidden" });
    if (mine.size >= maxTopics) return reply({ op: "error", topic, code: "too_many_topics" });
    mine.add(topic);
    hub.add(topic, sock);
    reply({ op: "subscribed", topic });
  };

  return {
    onOpen: (_evt: Event, w: WSContext) => {
      ws = w;
      timer = setInterval(() => {
        if (missed >= 2) return w.close(4000, "heartbeat timeout");
        missed++;
        reply({ op: "ping" });
      }, o.pingMs ?? 25_000);
    },
    onMessage: async (evt: MessageEvent) => {
      missed = 0; // any frame proves the client is alive
      try {
        await handle(evt.data);
      } catch (e) {
        logger.error({ message: "ws: message handling failed", error: processError(e) });
        reply({ op: "error", code: "internal" });
      }
    },
    onClose: () => {
      closed = true;
      clearInterval(timer);
      for (const t of mine) hub.remove(t, sock);
      mine.clear();
    },
  };
}
