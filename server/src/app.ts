import { getConnInfo } from "@hono/node-server/conninfo";
import { FeedbackRequest, HOT_MAX, InstallRequest, ObserveRequest, OPTOUT_DAYS, OptoutRequest } from "@lets-tag/shared";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import type { Config } from "./config.ts";
import { loggable, ping, type Db } from "./db/client.ts";
import { optOut, redeemChallenge, saveFeedback } from "./db/queries/installs.ts";
import type { Glossary } from "./glossary.ts";
import { ingest } from "./observe.ts";
import { operatorRoutes } from "./op.ts";
import { issueChallenge, issueToken, verifyChallenge, verifyToken } from "./pow.ts";
import { RateLimiter } from "./ratelimit.ts";
import { TABLE_EVERY_MS, type TableStore } from "./table.ts";
import { threadHot } from "./thread.ts";

const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Per-window quotas. Higher = more tolerant of heavy readers and of abuse alike. */
const LIMITS = {
  challengePerIp: { n: 30, ms: HOUR },
  installPerIp: { n: 10, ms: HOUR },
  observeRequestsPerToken: { n: 120, ms: HOUR },
  observeRepliesPerToken: { n: 3000, ms: HOUR },
  observeRepliesPerIp: { n: 10000, ms: HOUR },
  threadPerIp: { n: 600, ms: HOUR },
  feedbackPerInstall: { n: 20, ms: DAY },
  optoutPerInstall: { n: 3, ms: DAY },
};
/** The table changes at most once a generation; CDN and browser may reuse it that long. */
const TABLE_CACHE = `public, max-age=${TABLE_EVERY_MS / 1000}`;
/** Room for a realistic full batch of CJK text; a batch at every ObserveRequest limit at once can exceed it and is refused. */
const OBSERVE_MAX_BYTES = 12 * 1024 * 1024;

interface AppDeps {
  db: Db;
  config: Config;
  tables: TableStore;
  glossary: Glossary;
  limiter?: RateLimiter;
}

type Env = { Variables: { install: string } };

const nowSec = () => Math.floor(Date.now() / 1000);

export function createApp({ db, config, tables, glossary, limiter = new RateLimiter() }: AppDeps) {
  const app = new Hono<Env>();
  // As Hono's default handler, except that a failed query is logged without its parameters (client.ts loggable).
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(`${c.req.method} ${c.req.path} failed:`, err instanceof DrizzleQueryError ? loggable(err) : err);
    return c.text("Internal Server Error", 500);
  });

  const ip = (c: Context) =>
    config.ipHeader ? (c.req.header(config.ipHeader)?.split(",")[0]?.trim() ?? "unknown") : (getConnInfo(c).remote.address ?? "unknown");
  const take = (key: string, limit: { n: number; ms: number }, cost = 1) => limiter.take(key, limit.n, limit.ms, cost);
  const tooMany = (c: Context) => c.json({ error: "rate_limited" }, 429);

  async function body<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T> | null> {
    const raw = await c.req.json().catch(() => undefined);
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  app.get("/healthz", async (c) => {
    await ping(db);
    return c.json({ ok: true });
  });

  app.get("/v1/install/challenge", (c) => {
    if (!take(`challenge:${ip(c)}`, LIMITS.challengePerIp)) return tooMany(c);
    return c.json(issueChallenge(config.secret, config.powDifficulty, nowSec()));
  });

  app.post("/v1/install", async (c) => {
    if (!take(`install:${ip(c)}`, LIMITS.installPerIp)) return tooMany(c);
    const req = await body(c, InstallRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    const check = verifyChallenge(config.secret, req.challenge, req.nonce, nowSec());
    if (!check.ok) return c.json({ error: `challenge_${check.reason}` }, 400);
    if (!(await redeemChallenge(db, req.challenge, check.expiresAt))) return c.json({ error: "challenge_used" }, 400);
    return c.json({ token: issueToken(config.secret).token });
  });

  app.get("/v1/table", async (c) => {
    const t = await tables.fullTable();
    if (!t) return c.json({ error: "not_ready" }, 503);
    const etag = `"${t.version}"`;
    c.header("cache-control", TABLE_CACHE);
    c.header("etag", etag);
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
    c.header("content-type", "application/json; charset=utf-8");
    return c.body(t.body);
  });

  app.get("/v1/table/delta", async (c) => {
    const since = c.req.query("since");
    const d = since ? await tables.delta(since) : null;
    c.header("cache-control", TABLE_CACHE);
    if (!d) return c.json({ error: "unknown_base" }, 404);
    c.header("content-type", "application/json; charset=utf-8");
    return c.body(d.body);
  });

  // No install token: hot replies are read on a click, and a token would tie the reader to the thread.
  app.get("/v1/thread/:tid", async (c) => {
    if (!take(`thread:${ip(c)}`, LIMITS.threadPerIp)) return tooMany(c);
    const tid = Number(c.req.param("tid"));
    // The hot pids come from the reader's own page: NGA lists them on the thread's first page.
    const pids = (c.req.query("pids") ?? "").split(",").filter(Boolean).map(Number);
    if (!Number.isSafeInteger(tid) || tid <= 0 || pids.length > HOT_MAX || !pids.every((p) => Number.isSafeInteger(p) && p > 0)) {
      return c.json({ error: "bad_request" }, 400);
    }
    c.header("cache-control", "private, no-store");
    return c.json(await threadHot(db, config.quorum, tid, [...new Set(pids)], glossary.version));
  });

  if (config.operatorToken) app.route("/op/v1", operatorRoutes({ db, config, glossary, limiter, ip }));

  // Registered after the public routes: Hono runs middleware in registration order, so those never reach it.
  app.use("/v1/*", async (c, next) => {
    const h = c.req.header("authorization");
    const install = h?.startsWith("Bearer ") ? verifyToken(config.secret, h.slice(7)) : null;
    if (!install) return c.json({ error: "unauthorized" }, 401);
    c.set("install", install);
    await next();
  });

  app.post("/v1/observe", bodyLimit({ maxSize: OBSERVE_MAX_BYTES }), async (c) => {
    const install = c.get("install");
    if (!config.collect) return c.body(null, 202);
    if (!take(`observe:${install}`, LIMITS.observeRequestsPerToken)) return tooMany(c);
    const req = await body(c, ObserveRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    const replies = req.batch.reduce((n, t) => n + t.replies.length, 0);
    if (!take(`observe-replies:${install}`, LIMITS.observeRepliesPerToken, replies)) return tooMany(c);
    if (!take(`observe-replies-ip:${ip(c)}`, LIMITS.observeRepliesPerIp, replies)) return tooMany(c);
    await ingest(db, install, req, nowSec());
    return c.body(null, 202);
  });

  app.post("/v1/feedback", async (c) => {
    const install = c.get("install");
    if (!take(`feedback:${install}`, LIMITS.feedbackPerInstall)) return tooMany(c);
    const req = await body(c, FeedbackRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    await saveFeedback(db, install, req);
    return c.body(null, 204);
  });

  app.post("/v1/optout", async (c) => {
    if (!take(`optout:${c.get("install")}`, LIMITS.optoutPerInstall)) return tooMany(c);
    const req = await body(c, OptoutRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    // No verification: a false claim only hides someone's tags.
    await optOut(db, req.uid, nowSec() + OPTOUT_DAYS * 86400);
    return c.body(null, 204);
  });

  return app;
}
