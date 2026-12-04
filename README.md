# 🥖 baguette

**The Bun + Hono API framework your AI agent can't make a mess of.**

Generated backend code rots because there are a hundred ways to do everything.
baguette ships **one** — file-based routes, zod-first I/O, batteries included — and
enforces it with a checker your AI can't merge around. Blazingly fast, zero-config,
typed end to end.

[Docs](https://usebaguette.com) · [npm](https://www.npmjs.com/package/@prehoy/baguette) · [llms.txt](https://usebaguette.com/llms.txt)

## Quickstart

```bash
bun create baguette my-api
cd my-api && bun run dev     # → http://localhost:3000 · docs at /api/docs
```

Add an endpoint — the file's location is the URL, and one declaration gives you
validation, inferred types, OpenAPI docs, and an error funnel:

```ts
// api/customers/[id].ts  →  GET /api/customers/{id}
import { defineRoute, z } from "@prehoy/baguette";

export default defineRoute({
  method: "get",
  request: { params: z.object({ id: z.string() }) },
  response: z.object({ id: z.string(), name: z.string() }),
  handler: (c, { params }) => c.json({ id: params.id, name: "Ada" }),
});
```

```ts
// server.ts
import { serve } from "@prehoy/baguette";
serve({ routesDir: "./api" });   // routes loaded, docs live, done
```

## Built for AI agents

The thing that makes generated code a mess — infinite ways to structure it — is the
thing baguette removes. Every app on baguette is the same shape, so an agent (or a
new hire) can't drift:

- **One obvious way** — one route per file, all I/O through zod, no manual parsing.
- **A shipped [clean-code contract](./AGENTS.md)** every repo inherits — read by humans *and* the AI tools working in it.
- **`baguette/eslint` + `baguette check`** turn the conventions into CI failures, so an agent physically can't merge the mess.
- **[llms.txt](https://usebaguette.com/llms.txt)** — the whole framework, machine-readable, so agents get it right the first time.

## Batteries included — each opt-in

| | |
|---|---|
| **Routing** | File-based, `[id]` params, method-suffixed files, auto Scalar docs |
| **Validation** | zod-first: one schema → validation + types + OpenAPI |
| **Security** | Declarative per-route `auth`, rate limiting, security headers, CORS guard, body limits |
| **Real-time** | Opt-in WebSockets: authenticated topics with `publish()`, Redis fan-out, browser client; or a room/channel pub/sub |
| **Background** | `cron/` (memory/Postgres/Redis/SQLite locks), `queues/` (bee-queue), `automations/` (LISTEN/NOTIFY) |
| **Email** | React templates, browser preview, send via Resend/SMTP |
| **Ops** | `onBoot`/`onShutdown` + graceful SIGTERM, static/SPA serving, typed `defineEnv` |
| **Agnostic** | No ORM in the core — Prisma, Drizzle, or raw SQL |

Full docs: **[usebaguette.com/docs](https://usebaguette.com/docs)**

## Real-time topics

`ws: { auth: true }` adds an authenticated topic socket at `/api/ws`: one socket,
many topics, each guarded by an `authorize` hook. Existing apps are unchanged until
they opt in, and `/api/ws/:room/:channel` keeps working.

```ts
// realtime.ts
import { defineTopic, publish } from "@prehoy/baguette";

defineTopic("org/:orgId/chats", {
  authorize: (user, { orgId }) => user.orgId === orgId, // typed params; may be async
});

await publish("org/42/chats", { kind: "chat", chatId: "c1" }); // anywhere: routes, queues, cron
```

```ts
// server.ts
serve({ auth, ws: { auth: true, redis: tEnv.REDIS_URL } }); // redis: fan-out across replicas
```

- **Auth on the upgrade.** The app's `auth` resolver runs on the upgrade request (cookies),
  401 before the socket opens. Bearer clients call `POST /api/ws/ticket` (auth required)
  for a single-use ticket valid 30 s and connect with `?ticket=…`. The resolved user must
  be JSON-serializable (it is stored with the ticket).
- **Protocol** (JSON text frames): client sends `{op:"sub",topic}`, `{op:"unsub",topic}`,
  `{op:"pong"}`; server sends `{op:"subscribed",topic}`, `{op:"msg",topic,data}`,
  `{op:"error",topic?,code}` (`forbidden` for refused *and* unknown topics, `rate_limited`,
  `too_many_topics`, `bad_request`, `internal`) and `{op:"ping"}`.
- **Fan-out.** In memory by default. With `ws.redis`, every `publish` goes through one
  Redis/Dragonfly channel (`baguette:ws`) and each instance delivers to its own sockets;
  tickets live in Redis too. `publish` never throws (failures are logged).
- **Heartbeat.** `{op:"ping"}` every 25 s; a socket that misses two pongs (any frame
  counts) is closed with 4000.
- **Limits.** `maxTopics` (100 per socket), `maxMessageBytes` (4096; larger closes with
  1009), `subRateLimit` (60 `sub`s per minute per socket, through the rate-limit store).
  `ticketRateLimit` (30 tickets per minute per user). Also `pingMs` and `ticketTtlMs`.

Browser client (no Bun imports):

```ts
import { connect } from "@prehoy/baguette/client";

const rt = connect("/api/ws", {
  // ticket: () => fetch("/api/ws/ticket", { method: "POST", headers }).then(r => r.json()).then(j => j.ticket),
});
const off = rt.subscribe("org/42/chats", (data) => refetch());
rt.onResync(() => refetch()); // after every reconnect: anything sent during the gap is gone
```

It reconnects with capped backoff (0.5 s to 30 s), re-subscribes every topic, answers
pings, and treats 30 s of silence as a dead socket. `onResync` fires only after every
re-subscription is acked, so a refetch then covers everything missed. Pass
`onError: (topic, code) => …` to hear about refused subscriptions.

## Deploy

`bun create baguette` ships a Dockerfile — run it anywhere, or have it **managed on
[Berth](https://useberth.com)**. Building something bigger? [Talk to Prehoy](https://prehoy.com)
— we do the infra and the backend.

## Contributing / dev

```bash
bun install
bun test
bun run dev      # runs examples/ on :3000
```

MIT · a [Prehoy Industries](https://prehoy.com) project · [usebaguette.com](https://usebaguette.com)
