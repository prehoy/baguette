import path from "node:path";
import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import type { Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { serveStatic } from "hono/bun";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import type { AuthResolver } from "./defineRoute";
import { loadRoutes } from "./loadRoutes";
import type { RateLimitStore } from "./rateLimit";
import type { TopicSocketOptions } from "./realtime";
import { validateEnv } from "./env";
import logger from "./logger";

type HonoCors = NonNullable<Parameters<typeof cors>[0]>;
/** CORS options, plus `reflect: true` to echo the request Origin (valid with credentials). */
export type CorsOption = boolean | (HonoCors & { reflect?: boolean });

export interface AppOptions {
  routesDir?: string;
  basePath?: string;
  cors?: CorsOption;
  /** Resolve the current user; required if any route sets `auth: true`. */
  auth?: AuthResolver;
  /** Add HSTS, X-Content-Type-Options, X-Frame-Options, Referrer-Policy, etc. */
  securityHeaders?: boolean;
  /** Reject request bodies larger than this many bytes with 413. */
  bodyLimit?: number;
  /** Backing store for per-route `rateLimit` (default: memory, or redis via env). */
  rateLimitStore?: RateLimitStore;
  /**
   * Serve a static SPA (root dir) with an index.html fallback, mounted last.
   * Array form mounts one SPA per host; the entry without `host` is the
   * last-resort fallback and is mounted after all host-scoped ones.
   */
  spa?: string | Array<{ dir: string; host?: string }>;
  /**
   * Opt into WebSockets (off by default — no upgrade surface unless set).
   * `true` mounts the built-in room/channel pub/sub at /api/ws/:room/:channel.
   * `{ path }` customizes it; `{ pubsub: false }` wires the ws handler only, for
   * custom `upgradeWebSocket` routes you mount via `onApp`.
   * `{ auth: true }` adds the authenticated topic socket at `<basePath>/ws`
   * (+ `POST <basePath>/ws/ticket`); see `defineTopic` / `publish`.
   */
  ws?: boolean | ({ path?: string; pubsub?: boolean; auth?: boolean } & TopicSocketOptions);
  /**
   * Mount the email preview endpoint (off by default). `true` serves the
   * `emails/` dir at /api/emails (list) + /api/emails/:name (rendered HTML).
   * Gate it in production if you don't want templates exposed.
   */
  emails?: boolean | { dir?: string; path?: string };
  /** Escape hatch: mount custom middleware/static on the app before it listens. */
  onApp?: (app: OpenAPIHono) => void | Promise<void>;
  /** "basic": one metadata line per request (no body). false: off. */
  logRequests?: "basic" | false;
  docs?: { path?: string; specPath?: string; title?: string; theme?: string } | false;
  env?: { required?: string[] };
}

// Guard the classic footgun: origin:"*" + credentials is invalid per the CORS
// spec (browsers reject it). `reflect:true` echoes the Origin, which is valid.
function resolveCors(opt: CorsOption | undefined): HonoCors {
  if (opt === undefined || opt === true || opt === false) return { origin: "*" };
  const { reflect, ...rest } = opt;
  const wildcard = rest.origin === undefined || rest.origin === "*";
  if (rest.credentials && wildcard && !reflect) {
    throw new Error(
      'CORS: `credentials: true` is invalid with `origin: "*"`. Use `{ credentials: true, reflect: true }` ' +
        "to echo the request Origin, or set explicit `origin`s.",
    );
  }
  if (reflect) return { ...rest, origin: (o: string) => o };
  return rest;
}

/**
 * Builds the Hono app (middleware + routes + docs) without listening. `serve`
 * wraps this; tests call it directly and drive it with `app.request(...)`.
 */
export async function createApp(opts: AppOptions = {}): Promise<OpenAPIHono> {
  if (opts.env?.required) validateEnv(opts.env.required);

  // Format request-validation failures into the clean { error, issues } shape
  // (matching ErrorSchema) instead of leaking the raw ZodError blob to clients.
  const app = new OpenAPIHono({
    defaultHook: (result, c) => {
      if (!result.success) {
        const issues = result.error.issues.map((i) => ({
          field: i.path.join(".") || "(body)",
          message: i.message,
        }));
        const first = issues[0];
        return c.json(
          { error: first ? `${first.field}: ${first.message}` : "Invalid request", issues },
          400,
        );
      }
    },
  });

  if (opts.securityHeaders) app.use("*", secureHeaders());
  if (opts.cors !== false) app.use("*", cors(resolveCors(opts.cors)));
  if (opts.bodyLimit)
    app.use(
      "*",
      bodyLimit({ maxSize: opts.bodyLimit, onError: (c) => c.json({ error: "Payload too large" }, 413) }),
    );

  // Request id + lightweight logging. Perf: never reads/parses the body here —
  // handlers (via their zod schema) parse it lazily, only when they declare one.
  const logRequests = opts.logRequests ?? "basic";
  app.use("*", async (c, next) => {
    c.set("process_id", crypto.randomUUID());
    const start = Date.now();
    await next();
    if (logRequests !== false) {
      logger.info({
        message: `${c.req.method} ${c.req.path} ${c.res.status}`,
        method: c.req.method,
        path: c.req.path,
        status: c.res.status,
        ms: Date.now() - start,
        process_id: c.get("process_id"),
      });
    }
  });

  const basePath = opts.basePath ?? "/api";
  const routes = await loadRoutes(app, {
    routesDir: opts.routesDir ?? "./api",
    basePath,
    auth: opts.auth,
    rateLimitStore: opts.rateLimitStore,
  });
  logger.info({ message: `Loaded ${routes.length} routes` });

  if (opts.docs !== false) {
    const d = opts.docs ?? {};
    const docsPath = d.path ?? "/api/docs";
    const specPath = d.specPath ?? "/api/doc";
    const title = d.title ?? "baguette API";
    app.doc(specPath, { openapi: "3.1.0", info: { title, version: "v1" } });
    app.get(docsPath, Scalar({ url: specPath, theme: (d.theme ?? "purple") as never, pageTitle: title }));
  }

  if (opts.ws && (typeof opts.ws !== "object" || opts.ws.pubsub !== false)) {
    const { pubSubWebSocket } = await import("./websocket");
    const wsPath = (typeof opts.ws === "object" && opts.ws.path) || "/api/ws/:room/:channel";
    app.get(wsPath, pubSubWebSocket());
    logger.info({ message: `WebSocket pub/sub mounted at ${wsPath}` });
  }

  if (typeof opts.ws === "object" && opts.ws.auth) {
    if (!opts.auth) throw new Error("ws: { auth: true } needs an auth resolver (serve({ auth }))");
    const { mountTopicSocket } = await import("./realtime");
    const topicsPath = `${basePath}/ws`;
    await mountTopicSocket(app, { ...opts.ws, path: topicsPath, auth: opts.auth, rateLimitStore: opts.rateLimitStore });
    logger.info({ message: `WebSocket topics mounted at ${topicsPath}` });
  }

  if (opts.emails) {
    const { emailPreview } = await import("./email");
    const base = (typeof opts.emails === "object" && opts.emails.path) || "/api/emails";
    const h = emailPreview({ dir: typeof opts.emails === "object" ? opts.emails.dir : undefined });
    app.get(base, h);
    app.get(`${base}/:name`, h);
    logger.info({ message: `Email preview mounted at ${base}` });
  }

  // Custom mounting (cache headers, extra static, etc.) runs after the API so it
  // can't shadow it, and before the SPA fallback so it can't be shadowed by it.
  await opts.onApp?.(app);

  if (opts.spa) {
    const entries = typeof opts.spa === "string" ? [{ dir: opts.spa }] : [...opts.spa];
    // Host-scoped entries first so the hostless one stays the last-resort
    // fallback. Sort is stable, so caller order holds within each group.
    entries.sort((a, b) => (a.host ? 0 : 1) - (b.host ? 0 : 1));
    for (const { dir, host } of entries) {
      const indexPath = path.join(path.resolve(dir), "index.html");
      // Compare hostname only — the Host header carries :port, config values don't.
      const want = host?.split(":")[0].toLowerCase();
      const matches = (c: Context) =>
        !want || c.req.header("host")?.split(":")[0].toLowerCase() === want;
      const files = serveStatic({ root: dir });
      app.use("*", (c, next) => (matches(c) ? files(c, next) : next())); // real files (assets, /)
      // SPA deep-link fallback: any unmatched GET that isn't an API path gets
      // index.html, so client-side routes (/download, …) load. `serveStatic({ path })`
      // doesn't resolve reliably — read the file directly.
      app.get("*", async (c, next) => {
        if (!matches(c)) return next(); // another host's SPA (or nothing) handles it
        if (c.req.path.startsWith(basePath)) return c.notFound(); // let /api/* 404 as API
        const file = Bun.file(indexPath);
        return (await file.exists()) ? c.html(await file.text()) : c.notFound();
      });
    }
  }

  return app;
}
