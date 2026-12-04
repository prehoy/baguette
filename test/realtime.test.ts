import { afterAll, afterEach, expect, test } from "bun:test";
import { RedisClient } from "bun";
import { connect } from "../src/client";
import { createApp, defineTopic, memoryStore, publish, websocket } from "../src/index";
import { _closeHubs, type TopicSocketOptions } from "../src/realtime";

const FIX = `${import.meta.dir}/fixtures/api`;
const REDIS = Bun.env.TEST_REDIS_URL;
const COOKIE = { cookie: "session=ok" };

defineTopic("org/:orgId/chats", { authorize: (_user, { orgId }) => orgId === "o1" });
defineTopic("open/:x", { authorize: () => true });
defineTopic("slow/:x", { authorize: () => Bun.sleep(100).then(() => true) }); // widens the reconnect-to-ack gap

const servers: ReturnType<typeof Bun.serve>[] = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  _closeHubs();
});
afterAll(() => _closeHubs());

async function start(ws: TopicSocketOptions = {}) {
  const app = await createApp({
    routesDir: FIX,
    auth: (c) => (c.req.header("cookie") === "session=ok" ? { id: "u1" } : null),
    ws: { auth: true, ...ws },
    rateLimitStore: memoryStore(), // fresh counters per app
    logRequests: false,
    docs: false,
  });
  const server = Bun.serve({ port: 0, fetch: app.fetch, websocket });
  servers.push(server);
  return { app, http: `http://localhost:${server.port}`, url: `ws://localhost:${server.port}/api/ws` };
}

// A raw socket with an inbox, for driving the protocol by hand.
async function sock(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers } as any);
  const inbox: any[] = [];
  let closeCode: number | undefined;
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  ws.onclose = (e) => void (closeCode = e.code);
  await new Promise((res, rej) => ((ws.onopen = res), (ws.onerror = rej)));
  const until = async <T>(get: () => T | undefined, ms = 2000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = get();
      if (v !== undefined) return v;
      if (Date.now() > end) throw new Error("timed out");
      await Bun.sleep(5);
    }
  };
  return {
    ws,
    inbox,
    send: (m: object) => ws.send(JSON.stringify(m)),
    next: () => until(() => inbox.shift()),
    closed: () => until(() => closeCode),
  };
}

const ticketFor = async (http: string) => {
  const res = await fetch(`${http}/api/ws/ticket`, { method: "POST", headers: COOKIE });
  return ((await res.json()) as { ticket: string }).ticket;
};

test("cookie auth: 401 before upgrade without a session; sub + publish with one", async () => {
  const { app, url } = await start();
  expect((await app.request("/api/ws")).status).toBe(401);

  const s = await sock(url, COOKIE);
  s.send({ op: "sub", topic: "open/a" });
  expect(await s.next()).toEqual({ op: "subscribed", topic: "open/a" });
  await publish("open/a", { n: 1 });
  expect(await s.next()).toEqual({ op: "msg", topic: "open/a", data: { n: 1 } });

  s.send({ op: "unsub", topic: "open/a" });
  s.send({ op: "sub", topic: "open/b" }); // ack proves the unsub was processed first
  expect(await s.next()).toEqual({ op: "subscribed", topic: "open/b" });
  await publish("open/a", { n: 2 });
  await publish("open/b", { n: 3 });
  expect(await s.next()).toEqual({ op: "msg", topic: "open/b", data: { n: 3 } });
  s.ws.close();
});

test("ticket auth: auth-only issue, single use, expires", async () => {
  const { app, http, url } = await start({ ticketTtlMs: 100 });
  expect((await app.request("/api/ws/ticket", { method: "POST" })).status).toBe(401);

  const t = await ticketFor(http);
  const s = await sock(`${url}?ticket=${t}`);
  s.send({ op: "sub", topic: "open/t" });
  expect(await s.next()).toEqual({ op: "subscribed", topic: "open/t" });
  s.ws.close();

  expect((await app.request(`/api/ws?ticket=${t}`)).status).toBe(401); // used
  expect((await app.request("/api/ws?ticket=nope")).status).toBe(401);
  const late = await ticketFor(http);
  await Bun.sleep(150);
  expect((await app.request(`/api/ws?ticket=${late}`)).status).toBe(401); // expired
});

test("ticket endpoint is rate limited per user", async () => {
  const { app } = await start({ ticketRateLimit: { limit: 2, window: "1m" } });
  const post = () => app.request("/api/ws/ticket", { method: "POST", headers: COOKIE });
  expect((await post()).status).toBe(200);
  expect((await post()).status).toBe(200);
  const third = await post();
  expect(third.status).toBe(429);
  expect(third.headers.get("retry-after")).toBeTruthy();
});

test("authorize: refused and unknown topics get forbidden, no messages leak", async () => {
  const { url } = await start();
  const s = await sock(url, COOKIE);
  s.send({ op: "sub", topic: "org/o2/chats" });
  expect(await s.next()).toEqual({ op: "error", topic: "org/o2/chats", code: "forbidden" });
  s.send({ op: "sub", topic: "nope/x" });
  expect(await s.next()).toEqual({ op: "error", topic: "nope/x", code: "forbidden" });
  s.send({ op: "sub", topic: "org/o1/chats" });
  expect(await s.next()).toEqual({ op: "subscribed", topic: "org/o1/chats" });

  await publish("org/o2/chats", "secret");
  await publish("org/o1/chats", "ok");
  expect(await s.next()).toEqual({ op: "msg", topic: "org/o1/chats", data: "ok" });
  s.ws.close();
});

test("limits: topics per socket, sub rate limit, message size", async () => {
  const { url } = await start({ maxTopics: 1, subRateLimit: { limit: 2, window: "1m" }, maxMessageBytes: 200 });
  const s = await sock(url, COOKIE);
  s.send({ op: "sub", topic: "open/1" });
  expect(await s.next()).toEqual({ op: "subscribed", topic: "open/1" });
  s.send({ op: "sub", topic: "open/2" });
  expect(await s.next()).toEqual({ op: "error", topic: "open/2", code: "too_many_topics" });
  s.send({ op: "sub", topic: "open/3" });
  expect(await s.next()).toEqual({ op: "error", topic: "open/3", code: "rate_limited" });
  s.send({ op: "bogus" });
  expect(await s.next()).toEqual({ op: "error", code: "bad_request" });
  s.send({ op: "sub", topic: "x".repeat(300) });
  expect(await s.closed()).toBe(1009);
});

test("heartbeat: server pings, closes a socket that misses two pongs", async () => {
  const { url } = await start({ pingMs: 40 });
  const silent = await sock(url, COOKIE);
  const alive = await sock(url, COOKIE);
  alive.ws.onmessage = (e) => {
    if (JSON.parse(String(e.data)).op === "ping") alive.send({ op: "pong" });
  };
  expect(await silent.next()).toEqual({ op: "ping" });
  expect(await silent.closed()).toBe(4000);
  expect(alive.ws.readyState).toBe(WebSocket.OPEN);
  alive.ws.close();
});

test("client: reconnects after silence, re-subscribes and resyncs", async () => {
  const { http, url } = await start(); // server pings every 25 s, so the client hears nothing
  let tickets = 0;
  const conn = connect(url, { deadAfterMs: 150, ticket: () => (tickets++, ticketFor(http)) });
  const got: unknown[] = [];
  let resyncs = 0;
  conn.onResync(() => resyncs++);
  conn.subscribe("open/c", (d) => got.push(d));

  for (let i = 0; i < 100 && got.length === 0; i++) await (publish("open/c", "first"), Bun.sleep(20));
  expect(got[0]).toBe("first");
  for (let i = 0; i < 200 && resyncs === 0; i++) await Bun.sleep(10); // 150 ms silence -> drop -> reconnect
  expect(resyncs).toBeGreaterThan(0);
  expect(tickets).toBeGreaterThan(1); // a fresh ticket per connect

  got.length = 0;
  for (let i = 0; i < 100 && got.length === 0; i++) await (publish("open/c", "again"), Bun.sleep(20));
  expect(got[0]).toBe("again"); // re-subscribed on the new socket
  conn.close();
});

test("client: resync waits for the re-sub ack, so a publish in the gap is covered", async () => {
  const { http, url } = await start();
  let tickets = 0;
  let gapPublishedAt = 0;
  const conn = connect(url, {
    deadAfterMs: 300,
    ticket: async () => {
      const t = await ticketFor(http);
      // On the reconnect: publish while the server is still authorizing the re-sub (100 ms).
      if (++tickets === 2) setTimeout(() => ((gapPublishedAt = Date.now()), publish("slow/g", "gap")), 40);
      return t;
    },
  });
  let resyncAt = 0;
  conn.onResync(() => (resyncAt ||= Date.now()));
  const got: unknown[] = [];
  conn.subscribe("slow/g", (d) => got.push(d));

  for (let i = 0; i < 300 && !resyncAt; i++) await Bun.sleep(10);
  expect(gapPublishedAt).toBeGreaterThan(0);
  expect(resyncAt).toBeGreaterThanOrEqual(gapPublishedAt); // the refetch sees the gap message
  expect(got).toEqual([]); // it was published before the server held the subscription
  conn.close();
});

test("client: onError reports refused subscriptions", async () => {
  const { http, url } = await start();
  const errors: [string | undefined, string][] = [];
  const conn = connect(url, { ticket: () => ticketFor(http), onError: (t, code) => errors.push([t, code]) });
  conn.subscribe("org/o2/chats", () => {});
  for (let i = 0; i < 200 && errors.length === 0; i++) await Bun.sleep(10);
  expect(errors).toEqual([["org/o2/chats", "forbidden"]]);
  conn.close();
});

test.skipIf(!REDIS)("redis: publish fans out across two app instances; tickets shared", async () => {
  const a = await start({ redis: REDIS });
  const b = await start({ redis: REDIS });
  const sa = await sock(a.url, COOKIE);
  const sb = await sock(`${b.url}?ticket=${await ticketFor(a.http)}`); // ticket from A works on B
  for (const s of [sa, sb]) {
    s.send({ op: "sub", topic: "open/fan" });
    expect(await s.next()).toEqual({ op: "subscribed", topic: "open/fan" });
  }

  await publish("open/fan", 1);
  // A publish from another process (raw PUBLISH) reaches both too.
  const other = new RedisClient(REDIS!);
  await other.publish("baguette:ws", JSON.stringify({ op: "msg", topic: "open/fan", data: 2 }));
  other.close();

  for (const s of [sa, sb]) {
    expect(await s.next()).toEqual({ op: "msg", topic: "open/fan", data: 1 });
    expect(await s.next()).toEqual({ op: "msg", topic: "open/fan", data: 2 });
    s.ws.close();
  }
  await Bun.sleep(50);
  expect(sa.inbox).toEqual([]); // exactly once each
  expect(sb.inbox).toEqual([]);
});
