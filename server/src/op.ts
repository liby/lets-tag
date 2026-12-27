import { DISPUTE_INSTALLS } from "@lets-tag/shared";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { z } from "zod";
import { MAX_AGE_SEC } from "./aggregate.ts";
import { AnswerError, PURPOSES, STANCE_OPTIONS } from "./answers.ts";
import { classifierRank, classifiersAtLeast } from "./classifiers.ts";
import type { Config } from "./config.ts";
import type { Db, Tx } from "./db/client.ts";
import { optedOutAmong, withdrawnContexts, withFrozenItems } from "./db/queries/installs.ts";
import { addClassification } from "./db/queries/classifications.ts";
import { deleteOverride, drawReplies, labeledSet, replyDetail, reportedLabels, saveOverride, userDetail, versionAuthor, visibleCards, winnerOf } from "./db/queries/overrides.ts";
import { threadContexts, threadFloors } from "./db/queries/threads.ts";
import { replyRows } from "./db/queries/cards.ts";
import type { Glossary } from "./glossary.ts";
import { sameSig } from "./pow.ts";
import { parseReplies, PROMPT_VER } from "./prompt.ts";
import type { RateLimiter } from "./ratelimit.ts";
import { authorsKnown, replySlice, sliceAuthors, targetOf, type Slice } from "./slice.ts";
import { headOf, replyWork } from "./worker.ts";

const HOUR = 3600_000;
/** Failed operator logins per IP. Higher = more guesses at the token. */
const AUTH_FAILURES_PER_IP = { n: 20, ms: HOUR };
/** Slices per work request and labeled draws per sample. */
const MAX_WORK = 50;
const MAX_DRAW = 200;
/**
 * Draws per sample, each twice the slices still wanted, as replies naming no one or an unknown author are passed over.
 */
const DRAW_BATCHES = 10;
/** Reply versions one work request can exclude: a run's worth of targets. */
export const MAX_EXCLUDE = 5000;
export const MAX_OPTOUT_UIDS = 1000;
/** A classified slice with its output; floors of MAX_FLOORS full replies fit well within it. */
const CLASSIFICATION_MAX_BYTES = 2 * 1024 * 1024;

interface OpDeps {
  db: Db;
  config: Config;
  glossary: Glossary;
  limiter: RateLimiter;
  ip: (c: Context) => string;
}

const Classified = z.object({
  classifier: z.string(),
  prompt_ver: z.string(),
  model: z.string().max(200),
  /** Picture paths sent with the request, in the order prompt.ts numbers them; null when none were sent. */
  attached: z.array(z.string()).nullable(),
  slice: z.custom<Slice>((v) => typeof v === "object" && v !== null && Array.isArray((v as Slice).floors)),
  output: z.unknown(),
});

const Work = z.object({
  classifier: z.string(),
  scope: z.enum(["pending", "images", "reclassify"]).default("pending"),
  limit: z.number().int().min(1).max(MAX_WORK).default(10),
  /** Only replies of this many most active authors: the share of a cold start's backlog the operator takes. */
  authors: z.number().int().min(1).optional(),
  /** Reply versions the caller already tried in this run: still pending, but not to be handed out again. */
  exclude: z.array(z.tuple([z.number().int(), z.string()])).max(MAX_EXCLUDE).default([]),
});

const OverrideBody = z.object({
  /** The reply version the person read; a correction never moves to another one. */
  content_hash: z.string(),
  /** The slice the person labeled from; the label is refused when the reply's slice is no longer that one. */
  item: z.unknown().optional(),
  stances: z.array(z.object({ key: z.string(), stance: z.enum(STANCE_OPTIONS) })),
  purpose: z.enum(PURPOSES).nullable().optional(),
  sarcasm: z.boolean().nullable().optional(),
  source: z.enum(["random", "case"]),
  by: z.string().min(1).max(100),
  note: z.string().max(500).nullable().optional(),
});

/**
 * The operator's routes, mounted at /op/v1: hand out slices to local classifiers and take their classifications back,
 * show and correct single replies, and keep the labeled set. Every check that keeps stored classifications sound runs
 * here, so a local classifier needs only the token.
 */
export function operatorRoutes({ db, config, glossary, limiter, ip }: OpDeps): Hono {
  const app = new Hono();
  const token = config.operatorToken!;

  app.use("*", async (c, next) => {
    const key = `op-auth:${ip(c)}`;
    // Once the failures run out, no token from that address is checked, right or wrong, until the window ends.
    const wait = limiter.retryAfter(key, AUTH_FAILURES_PER_IP.n);
    if (wait) return c.json({ error: "rate_limited" }, 429, { "Retry-After": String(wait) });
    const h = c.req.header("authorization") ?? "";
    if (!(h.startsWith("Bearer ") && sameSig(h.slice(7), token))) {
      limiter.take(key, AUTH_FAILURES_PER_IP.n, AUTH_FAILURES_PER_IP.ms);
      return c.json({ error: "unauthorized" }, 401);
    }
    c.header("cache-control", "no-store");
    await next();
  });

  const pidOf = (c: Context) => {
    const pid = Number(c.req.param("pid"));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  };
  /** The reply's winning version and a one-target slice of it; null when no version reached quorum, `slice` null when its text is gone or it names no one. */
  const sliceOf = async (pid: number, connection: Db | Tx = db) => {
    const w = await winnerOf(connection, config.quorum, pid);
    if (!w) return null;
    const [contexts, floors] = await Promise.all([threadContexts(connection, config.quorum, [w.tid]), threadFloors(connection, config.quorum, [w.tid])]);
    const context = contexts.get(w.tid);
    const head = context && headOf(w.tid, context);
    const rows = floors.get(w.tid) ?? [];
    const row = rows.find((r) => r.pid === pid && r.contentHash === w.contentHash);
    if (!head || !row) return { winner: w, slice: null };
    const slice = replySlice(glossary, head, rows, [row]);
    return { winner: w, slice: slice.floors.some((f) => f.target?.candidates.length) ? slice : null };
  };

  app.post("/work", async (c) => {
    const body = Work.safeParse(await c.req.json().catch(() => null));
    if (!body.success || classifierRank(body.data.classifier) < 0) return c.json({ error: "bad_request" }, 400);
    const { classifier, scope, limit, exclude, authors } = body.data;
    const v = { classifier, promptVer: PROMPT_VER, glossaryVer: glossary.version };
    const slices = await replyWork({ db, quorum: config.quorum, glossary }, v, classifiersAtLeast(classifier), scope, exclude, limit, authors);
    return c.json({ prompt_ver: PROMPT_VER, glossary_ver: glossary.version, slices });
  });

  // Each target is checked against what is stored now: the same reply version with its text kept, the same candidates
  // and glossary entries, its author not opted out. Text and picture paths are taken from storage, not from the body.
  app.post("/classifications", bodyLimit({ maxSize: CLASSIFICATION_MAX_BYTES }), async (c) => {
    const parsedBody = Classified.safeParse(await c.req.json().catch(() => null));
    if (!parsedBody.success) return c.json({ error: "bad_request" }, 400);
    const { classifier, prompt_ver, model, attached, slice, output } = parsedBody.data;
    if (classifierRank(classifier) < 0) return c.json({ error: "unknown_classifier" }, 400);
    if (prompt_ver !== PROMPT_VER) return c.json({ error: "stale_prompt", prompt_ver: PROMPT_VER }, 409);
    if (slice.kind !== "reply") return c.json({ error: "bad_request" }, 400);
    const [contexts, stored] = await Promise.all([threadContexts(db, config.quorum, [slice.tid]), threadFloors(db, config.quorum, [slice.tid])]);
    const context = contexts.get(slice.tid);
    const head = context && headOf(slice.tid, context);
    const rows = stored.get(slice.tid) ?? [];
    const targetRows = slice.floors.flatMap((f) => rows.filter((r) => r.pid === f.target?.pid && r.contentHash === f.target.contentHash));
    const optedOut = await optedOutAmong(db, targetRows.map((r) => r.uid));
    const results: { pid: number; ok: boolean; reason?: string; images_seen?: boolean }[] = [];
    const floors = [];
    for (const f of slice.floors) {
      if (!f.target) {
        floors.push(f);
        continue;
      }
      const row = rows.find((r) => r.pid === f.target!.pid && r.contentHash === f.target!.contentHash);
      const now = row && head ? targetOf(glossary, head.subject, row) : null;
      const reason = !row || !now ? "gone" : now.termsHash !== f.target.termsHash ? "stale_terms" : optedOut.has(row.uid) ? "opted_out" : null;
      if (reason) {
        results.push({ pid: f.target.pid, ok: false, reason });
        floors.push({ ...f, target: null });
        continue;
      }
      floors.push({ ...f, text: row!.ownText, images: row!.images, quote: row!.quotedText === null ? null : f.quote && { ...f.quote, text: row!.quotedText, images: row!.quotedImages }, target: { ...f.target, candidates: now!.candidates } });
    }
    let parsed;
    try {
      parsed = parseReplies({ ...slice, floors }, output, attached);
    } catch (e) {
      if (e instanceof AnswerError) return c.json({ error: "bad_output", reason: e.message }, 422);
      throw e;
    }
    const v = { classifier, promptVer: PROMPT_VER, glossaryVer: glossary.version, model };
    for (const j of parsed.classified) {
      const t = floors.find((f) => f.target?.pid === j.pid)!.target!;
      await addClassification(db, v, { ...j, termsHash: t.termsHash, candidates: t.candidates });
      results.push({ pid: j.pid, ok: true, images_seen: j.imagesSeen });
    }
    for (const r of parsed.rejected) results.push({ pid: r.pid, ok: false, reason: r.reason });
    return c.json({ results });
  });

  // A local classifier checks a slice's authors right before sending it: they can opt out after it was handed out.
  app.post("/optouts", async (c) => {
    const id = z.number().int();
    const quote = z.object({ pid: id, uid: id, hash: z.string().nullable() });
    const frozen = z.object({ pid: id, hash: z.string(), revision: z.string() });
    const context = z.object({ tid: id.nullable(), quotes: z.array(quote), frozen: frozen.optional() });
    const body = z.object({ uids: z.array(id).max(MAX_OPTOUT_UIDS), contexts: z.array(context).max(MAX_OPTOUT_UIDS).optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const { contexts, uids } = body.data;
    const withdrawn = contexts && await withdrawnContexts(db, contexts);
    return c.json({ opted_out: [...(await optedOutAmong(db, uids))], withdrawn });
  });

  app.get("/replies/:pid", async (c) => {
    const pid = pidOf(c);
    if (!pid) return c.json({ error: "bad_request" }, 400);
    const [detail, current] = await Promise.all([replyDetail(db, pid), sliceOf(pid)]);
    if (detail.versions.length === 0) return c.json({ error: "not_found" }, 404);
    return c.json({ ...detail, winner: current?.winner ?? null, slice: current?.slice ?? null });
  });

  app.put("/overrides/:pid", async (c) => {
    const pid = pidOf(c);
    const body = OverrideBody.safeParse(await c.req.json().catch(() => null));
    if (!pid || !body.success) return c.json({ error: "bad_request" }, 400);
    const o = body.data;
    const unknown = o.stances.find((s) => !glossary.entities[s.key]);
    if (unknown) return c.json({ error: "unknown_entity", key: unknown.key }, 400);
    // Build the sample under the same lock that protects its authors until the write commits.
    return withFrozenItems(db, async tx => {
      const current = await sliceOf(pid, tx);
      if (!current) return c.json({ error: "not_found" }, 404);
      const contentHash = o.content_hash;
      const uid = await versionAuthor(tx, pid, contentHash);
      if (uid === null) return c.json({ error: "unknown_version" }, 404);
      if (o.item !== undefined && JSON.stringify(o.item) !== JSON.stringify(current.slice)) return c.json({ error: "stale_item" }, 409);
      // The slice can be frozen only for the version it shows.
      const freeze = contentHash === current.winner.contentHash && current.slice && authorsKnown(current.slice) ? current.slice : null;
      const frozen = await saveOverride(tx, {
        pid,
        contentHash,
        uid,
        stances: o.stances.map((s) => ({ key: s.key, name: glossary.entities[s.key]!.name, stance: s.stance })),
        purpose: o.purpose ?? null,
        sarcasm: o.sarcasm ?? null,
        source: o.source,
        by: o.by,
        note: o.note ?? null,
        item: freeze,
        itemUids: freeze ? sliceAuthors(freeze) : null,
      });
      return c.json({ pid, content_hash: contentHash, frozen });
    });
  });

  app.delete("/overrides/:pid", async (c) => {
    const pid = pidOf(c);
    const contentHash = c.req.query("content_hash");
    if (!pid || !contentHash) return c.json({ error: "bad_request" }, 400);
    return (await deleteOverride(db, pid, contentHash)) ? c.body(null, 204) : c.json({ error: "not_found" }, 404);
  });

  app.get("/users/:uid", async (c) => {
    const uid = Number(c.req.param("uid"));
    if (!Number.isSafeInteger(uid) || uid <= 0) return c.json({ error: "bad_request" }, 400);
    return c.json(await userDetail(db, uid));
  });

  /**
   * Labels readers reported, labels resting on a single floor, and replies whose entities classifiers call in opposite
   * directions: the ones most worth a person's look.
   */
  app.get("/review", async (c) => {
    const since = Math.floor(Date.now() / 1000) - MAX_AGE_SEC;
    const [reported, cards, rows] = await Promise.all([reportedLabels(db, DISPUTE_INSTALLS), visibleCards(db), replyRows(db, config.quorum, since, glossary.version)]);
    const conflicts = rows.flatMap((r) => (r.classification?.conflicts.length ? [{ pid: r.pid, tid: r.tid, uid: r.uid, entities: r.classification.conflicts }] : []));
    const single = cards.flatMap(({ uid, card }) => (card.cardOnly ?? card.labels).filter((l) => l.evidence.length === 1).map((l) => ({ uid, label: l })));
    return c.json({ reported, single_evidence: single, conflicts });
  });

  app.post("/gold/sample", async (c) => {
    const body = z.object({ n: z.number().int().min(1).max(MAX_DRAW), classified_by: z.string().nullable().optional() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "bad_request" }, 400);
    const { n } = body.data;
    const slices: Slice[] = [];
    // Why the others were passed over. A thread whose opening post's author no reader reported gets one once a reader
    // opens page 1 with the extension; one whose author opted out shows none either, and stays out.
    const skipped = { no_slice: 0, unknown_op: 0, unknown_quote: 0 };
    const unknownOp = new Set<number>();
    const drawnPids: number[] = [];
    for (let batch = 0; slices.length < n && batch < DRAW_BATCHES; batch++) {
      const drawn = await drawReplies(db, config.quorum, (n - slices.length) * 2, body.data.classified_by ?? null, glossary.version, drawnPids);
      if (drawn.length === 0) break;
      for (const d of drawn) {
        if (slices.length >= n) break;
        drawnPids.push(d.pid);
        const s = (await sliceOf(d.pid))?.slice;
        // A label is kept for evaluation only with the slice it was made from, which needs every author it shows known.
        if (!s) skipped.no_slice++;
        else if (s.opUids.length !== 1) {
          skipped.unknown_op++;
          // Readers who named different authors are not settled by another visit.
          if (s.opUids.length === 0) unknownOp.add(s.tid);
        } else if (!authorsKnown(s)) skipped.unknown_quote++;
        else slices.push(s);
      }
    }
    return c.json({ slices, skipped, unknown_op_tids: [...unknownOp] });
  });

  app.get("/gold", async (c) => c.json(await labeledSet(db)));

  return app;
}
