/**
 * Long-running Node server (orkestr.eu, pxxl.app, Render, Fly, a VPS, Docker …). One process serves the built
 * frontend (web/dist) and /api, with no per-request time cap:
 *  - chat segments run up to EDGEMIND_SEGMENT_SECONDS (default 600) before the usual `continue` hand-off;
 *  - background runs and internal jobs execute in-process (the default Platform behaviour);
 *  - a built-in scheduler calls the cron dispatcher every minute (EDGEMIND_SCHEDULER=off disables it).
 * Database: the Neon HTTP driver for *.neon.tech URLs, node-postgres (TCP pool) for any other Postgres.
 */
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { createApp } from "../app";
import { createNeonDatabase, type Database } from "../db/client";
import { createPgDatabase } from "../db/node-pg";
import { ENV_KEYS, OPTIONAL_ENV_KEYS } from "../env";
import { useNodeQuickJS } from "../sandbox/quickjs-node";
import { cronInternalToken } from "../routes/schedules";

export interface NodeServerOptions {
  port?: number;
  host?: string;
  /** Folder with the built frontend (index.html). Default: $STATIC_DIR or ./web/dist. */
  staticDir?: string;
  env?: Record<string, string | undefined>;
}

const isNeonUrl = (url: string) => /\.neon\.tech[/:?]|\.neon\.tech$/.test(url) || process.env.EDGEMIND_DB_DRIVER === "neon";

export function nodeSegmentBudget(env: Record<string, string | undefined>) {
  const s = Number(env.EDGEMIND_SEGMENT_SECONDS);
  const softMs = Number.isFinite(s) && s >= 30 ? Math.min(s, 3600) * 1000 : 600_000;
  return { softMs };
}

export function startNodeServer(opts: NodeServerOptions = {}) {
  useNodeQuickJS();
  const penv = opts.env ?? process.env;
  const env = Object.fromEntries([...ENV_KEYS, ...OPTIONAL_ENV_KEYS].map((k) => [k, penv[k]]));
  const port = opts.port ?? (Number(penv.PORT) || 3000);
  const host = opts.host ?? penv.HOST ?? "0.0.0.0";
  const staticDir = resolve(opts.staticDir ?? penv.STATIC_DIR ?? "web/dist");

  const pools = new Map<string, Database>();
  const api = createApp({
    getDatabase: (e) => {
      if (isNeonUrl(e.DATABASE_URL)) return createNeonDatabase(e.DATABASE_URL);
      let d = pools.get(e.DATABASE_URL);
      if (!d) pools.set(e.DATABASE_URL, (d = createPgDatabase(e.DATABASE_URL, { max: Number(penv.PG_POOL_MAX) || 5 })));
      return d;
    },
    platform: { name: "node", segment: nodeSegmentBudget(penv) },
  });

  const root = new Hono();
  root.get("/healthz", (c) => c.text("ok"));
  root.all("/api", (c) => api.fetch(c.req.raw, env));
  root.all("/api/*", (c) => api.fetch(c.req.raw, env));
  if (existsSync(resolve(staticDir, "index.html"))) {
    root.use("/*", serveStatic({ root: staticDir, onFound: (path, c) => {
      if (/\/assets\//.test(path)) c.header("cache-control", "public, max-age=31536000, immutable");
    } }));
    root.get("*", serveStatic({ path: resolve(staticDir, "index.html") })); // SPA fallback
  } else {
    console.warn(`[edgemind] ${staticDir}/index.html not found: serving /api only (run \`npm run build\` first)`);
  }

  const server = serve({ fetch: root.fetch, port, hostname: host, createServer }, (i) =>
    console.log(`[edgemind] listening on http://${host}:${i.port} (static: ${staticDir})`),
  );

  // Built-in scheduler: same dispatcher Netlify's scheduled function calls, every minute, in-process.
  let timer: ReturnType<typeof setInterval> | undefined;
  if ((penv.EDGEMIND_SCHEDULER ?? "on").toLowerCase() !== "off") {
    const tick = async () => {
      try {
        const secret = String(env.JWT_SECRET || "unset");
        const req = new Request(`http://127.0.0.1:${port}/api/cron/tick`, { method: "POST", headers: { "x-edgemind-cron": await cronInternalToken(secret), "x-edgemind-cron-source": "node-scheduler" } });
        const res = await api.fetch(req, env);
        if (res.status >= 400) console.warn("[edgemind] cron tick", res.status, await res.text().catch(() => ""));
      } catch (e) {
        console.error("[edgemind] cron tick failed", e);
      }
    };
    const first = setTimeout(tick, 15_000);
    timer = setInterval(tick, 60_000);
    timer.unref?.();
    first.unref?.();
  }

  const shutdown = () => {
    if (timer) clearInterval(timer);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
  return server;
}
