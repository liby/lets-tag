import { getConnInfo } from "@hono/node-server/conninfo";
import {
  FeedbackRequest, InstallRequest, ObserveRequest, OPTOUT_DAYS, OptoutRequest, ReadTokenError, ReadTokenRequest, ThreadHotRequest, UsersByNameRequest, UsersLookupRequest, UserWordsRequest,
} from "@lets-tag/shared";
import { DrizzleQueryError } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { createMiddleware } from "hono/factory";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod/mini";
import type { Config } from "./config.ts";
import { loggable, ping, type Db } from "./db/client.ts";
import { optOut, redeemChallenge, saveFeedback } from "./db/queries/installs.ts";
import { userWords } from "./db/queries/words.ts";
import type { Glossary } from "./glossary.ts";
import { ingest } from "./observe.ts";
import { operatorRoutes } from "./op.ts";
import { issueChallenge, issueReadToken, issueToken, READ_POW_DIFFICULTY, verifyChallenge, verifyReadToken, verifyToken, type ChallengePurpose, type Reader } from "./pow.ts";
import { RateLimiter } from "./ratelimit.ts";
import type { TableStore } from "./table.ts";
import { threadHot } from "./thread.ts";
import type { Vocabulary } from "./words.ts";

const tokenError = ReadTokenError.def.entries;
const HOUR = 3600_000;
const DAY = 24 * HOUR;
/** Per-window quotas. Higher = more tolerant of heavy readers and of abuse alike. */
const LIMITS = {
  challengePerIp: { n: 30, ms: HOUR },
  installPerIp: { n: 10, ms: HOUR },
  observeRequestsPerToken: { n: 120, ms: HOUR },
  observeRepliesPerToken: { n: 3000, ms: HOUR },
  observeRepliesPerIp: { n: 10000, ms: HOUR },
  readTokenPerIp: { n: 30, ms: HOUR },
  threadPerIp: { n: 600, ms: HOUR },
  feedbackPerInstall: { n: 20, ms: DAY },
  optoutPerInstall: { n: 3, ms: DAY },
};
const READ_LIMITS = {
  web: { minute: 30, hour: 120, day: 480, ipFactor: 5 },
  extension: { minute: 300, hour: 3000, day: 12000, ipFactor: 5 },
  byName: { minute: 10, hour: 60, day: 240, ipFactor: 10 },
  words: { minute: 30, hour: 120, day: 480, ipFactor: 5 },
};

/** Room for a realistic full batch of CJK text; a batch at every ObserveRequest limit at once can exceed it and is refused. */
const OBSERVE_MAX_BYTES = 12 * 1024 * 1024;

interface AppDeps {
  db: Db;
  config: Config;
  tables: TableStore;
  glossary: Glossary;
  vocab: Vocabulary;
}

type Env = { Variables: { install: string; reader: Reader } };

const nowSec = () => Math.floor(Date.now() / 1000);

async function checkTurnstile(secret: string, token: string, ip: string, hosts: Set<string>) {
  try {
    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      body: new URLSearchParams({ secret, response: token, remoteip: ip }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) {
      console.warn("Turnstile unavailable: HTTP", res.status);
      return tokenError.turnstile_unavailable;
    }
    const result = await res.json() as { success: boolean; hostname: string; "error-codes"?: string[]; metadata?: { result_with_testing_key?: boolean } };
    if (typeof result.success !== "boolean") throw new SyntaxError();
    if (!result.success) {
      const codes = result["error-codes"] ?? [];
      if (codes.some((code) => code === "invalid-input-response" || code === "timeout-or-duplicate" || code === "missing-input-response")) return tokenError.turnstile_failed;
      console.warn("Turnstile unavailable:", codes);
      return tokenError.turnstile_unavailable;
    }
    if (result.metadata?.result_with_testing_key !== true && !hosts.has(result.hostname)) return tokenError.turnstile_failed;
  } catch (error) {
    console.warn("Turnstile unavailable:", error instanceof Error ? error.name : "unknown");
    return tokenError.turnstile_unavailable;
  }
}

export function createApp({ db, config, tables, glossary, vocab }: AppDeps) {
  const app = new Hono<Env>();
  const limiter = new RateLimiter();
  // As Hono's default handler, except that a failed query is logged without its parameters (client.ts loggable).
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error(`${c.req.method} ${c.req.path} failed:`, err instanceof DrizzleQueryError ? loggable(err) : err);
    return c.text("Internal Server Error", 500);
  });

  const ip = (c: Context) =>
    config.ipHeader ? (c.req.header(config.ipHeader)?.split(",")[0]?.trim() ?? "unknown") : (getConnInfo(c).remote.address ?? "unknown");
  function take(key: string, limit: { n: number; ms: number }, cost = 1) {
    checkLimit(limiter.take(key, limit.n, limit.ms, cost));
  }

  function takeRead(c: Context<Env>, kind: keyof typeof READ_LIMITS, cost = 1) {
    const { minute, hour, day, ipFactor } = READ_LIMITS[kind];
    const token = `${kind}:${c.get("reader").id}`;
    const address = `${kind}-ip:${ip(c)}`;
    checkLimit(limiter.takeAll([
      { key: `${token}:m`, n: minute, ms: 60_000 },
      { key: `${token}:h`, n: hour, ms: HOUR },
      { key: `${token}:d`, n: day, ms: DAY },
      { key: `${address}:m`, n: minute * ipFactor, ms: 60_000 },
      { key: `${address}:h`, n: hour * ipFactor, ms: HOUR },
      { key: `${address}:d`, n: day * ipFactor, ms: DAY },
    ], cost));
  }

  function checkLimit(wait: number) {
    if (wait) {
      const res = Response.json({ error: "rate_limited" }, { status: 429, headers: { "Retry-After": String(wait) } });
      throw new HTTPException(429, { res });
    }
  }

  async function redeem(req: { challenge: string; nonce: string }, purpose: ChallengePurpose) {
    const check = verifyChallenge(config.secret, req.challenge, req.nonce, nowSec(), purpose);
    if (!check.ok) return tokenError[`challenge_${check.reason}`];
    if (!(await redeemChallenge(db, req.challenge, check.expiresAt))) return tokenError.challenge_used;
  }

  async function body<T extends z.ZodMiniType>(c: Context, schema: T): Promise<z.infer<T> | null> {
    const raw = await c.req.json().catch(() => undefined);
    const parsed = schema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  app.get("/healthz", async (c) => {
    await ping(db);
    return c.json({ ok: true });
  });

  app.get("/v1/install/challenge", (c) => {
    take(`challenge:${ip(c)}`, LIMITS.challengePerIp);
    return c.json(issueChallenge(config.secret, config.powDifficulty, nowSec()));
  });

  app.post("/v1/install", async (c) => {
    take(`install:${ip(c)}`, LIMITS.installPerIp);
    const req = await body(c, InstallRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    const error = await redeem(req, "challenge");
    if (error) return c.json({ error }, 400);
    return c.json({ token: issueToken(config.secret).token });
  });

  const hosts = new Set(["localhost", "127.0.0.1", ...config.webOrigins.map((origin) => new URL(origin).hostname)]);
  const web = cors({
    origin: (origin) => config.webOrigins.includes(origin) || /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin) ? origin : null,
    allowMethods: ["GET", "POST"],
    exposeHeaders: ["Retry-After"],
    maxAge: 7200,
  });
  app.use("/v1/read-token/*", web);
  app.get("/v1/read-token/challenge", (c) => {
    take(`read-challenge:${ip(c)}`, LIMITS.challengePerIp);
    return c.json(issueChallenge(config.secret, READ_POW_DIFFICULTY, nowSec(), "read-challenge"));
  });

  app.post("/v1/read-token", async (c) => {
    take(`read-token:${ip(c)}`, LIMITS.readTokenPerIp);
    const req = await body(c, ReadTokenRequest);
    if (!req) return c.json({ error: tokenError.bad_request }, 400);
    if ("turnstile" in req) {
      if (!config.turnstileSecret) return c.json({ error: tokenError.turnstile_unavailable }, 400);
      const error = await checkTurnstile(config.turnstileSecret, req.turnstile, ip(c), hosts);
      if (error) return c.json({ error }, 400);
    } else {
      const error = await redeem(req, "read-challenge");
      if (error) return c.json({ error }, 400);
    }
    const extension = "challenge" in req && /^(chrome|moz)-extension:\/\//.test(c.req.header("origin") ?? "");
    return c.json(issueReadToken(config.secret, nowSec(), extension ? "extension" : "web"));
  });

  app.use("/v1/users/*", web, async (c, next) => {
    const h = c.req.header("authorization");
    const reader = h?.startsWith("Bearer ") ? verifyReadToken(config.secret, h.slice(7), nowSec()) : null;
    if (!reader) return c.json({ error: "unauthorized" }, 401);
    if (reader.client === "extension" && c.req.path !== "/v1/users/lookup") return c.json({ error: "forbidden" }, 403);
    c.set("reader", reader);
    await next();
  });

  app.post("/v1/users/lookup", async (c) => {
    const req = await body(c, UsersLookupRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    takeRead(c, c.get("reader").client, req.uids.length);
    const result = tables.lookup(req.uids);
    return result ? c.json(result) : c.json({ error: "not_ready" }, 503);
  });

  app.post("/v1/users/by-name", async (c) => {
    const req = await body(c, UsersByNameRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    takeRead(c, "byName");
    const result = tables.lookup(req.name);
    return result ? c.json(result) : c.json({ error: "not_ready" }, 503);
  });

  app.post("/v1/users/words", async (c) => {
    const req = await body(c, UserWordsRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    takeRead(c, "words");
    c.header("cache-control", "private, no-store");
    return c.json(await userWords(db, config.quorum, vocab, req.uid, nowSec()));
  });

  app.post("/v1/threads/hot", async (c) => {
    take(`thread:${ip(c)}`, LIMITS.threadPerIp);
    const req = await body(c, ThreadHotRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    c.header("cache-control", "private, no-store");
    return c.json(await threadHot(db, config.quorum, req.tid, [...new Set(req.pids)], glossary.version));
  });

  if (config.operatorToken) app.route("/op/v1", operatorRoutes({ db, config, glossary, limiter, ip }));

  const requireInstall = createMiddleware<Env>(async (c, next) => {
    const h = c.req.header("authorization");
    const install = h?.startsWith("Bearer ") ? verifyToken(config.secret, h.slice(7)) : null;
    if (!install) return c.json({ error: "unauthorized" }, 401);
    c.set("install", install);
    await next();
  });

  app.post("/v1/observe", requireInstall, bodyLimit({ maxSize: OBSERVE_MAX_BYTES }), async (c) => {
    const install = c.get("install");
    if (!config.collect) return c.body(null, 202);
    take(`observe:${install}`, LIMITS.observeRequestsPerToken);
    const req = await body(c, ObserveRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    const replies = req.batch.reduce((n, t) => n + t.replies.length, 0);
    take(`observe-replies:${install}`, LIMITS.observeRepliesPerToken, replies);
    take(`observe-replies-ip:${ip(c)}`, LIMITS.observeRepliesPerIp, replies);
    await ingest(db, install, req, nowSec(), config.quorum);
    return c.body(null, 202);
  });

  app.post("/v1/feedback", requireInstall, async (c) => {
    const install = c.get("install");
    take(`feedback:${install}`, LIMITS.feedbackPerInstall);
    const req = await body(c, FeedbackRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    await saveFeedback(db, install, req);
    return c.body(null, 204);
  });

  app.post("/v1/optout", requireInstall, async (c) => {
    take(`optout:${c.get("install")}`, LIMITS.optoutPerInstall);
    const req = await body(c, OptoutRequest);
    if (!req) return c.json({ error: "bad_request" }, 400);
    // Verifying ownership would link an install to an account. A false claim hides the user temporarily and drops labeled samples.
    await optOut(db, req.uid, nowSec() + OPTOUT_DAYS * 86400);
    tables.hide(req.uid);
    return c.body(null, 204);
  });

  return app;
}
