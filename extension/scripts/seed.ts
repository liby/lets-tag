// Operator cold start: a guest browser with the extension reads the boards' threads active in the last few days, so the
// extension parses and uploads them as it does for a reader, minus the replies older than `--days` that those pages also
// hold. A reader's extension never crawls.
//
//   node scripts/seed.ts --server http://localhost:7457 --days 7 --max-pages 300
//
// With `--pids <file>`, the JSON array of `{tid, pid}` that `server/scripts/history.ts unseen` makes from the operator's
// reply-history lookups (`history.js`), it reads the page holding each listed reply instead of the boards' threads.
//
// The profile under `--home` is one install: its id (printed, never the token) goes into the server's TRUSTED_INSTALLS.
// Rerunning with the same home resumes: full pages already read are skipped, and views still queued upload from there.
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import type { Page } from "@playwright/test";
import { BOARDS, type ThreadObservation } from "@lets-tag/shared";
import { agreeToContribute, buildExtension, dropQueuedRepliesBefore, launch, makeQueueDue, storageGet, type Session } from "../e2e/launch.ts";

const { values: opt } = parseArgs({
  options: {
    server: { type: "string", default: "http://localhost:7457" },
    boards: { type: "string", default: [...BOARDS.keys()].join(",") },
    days: { type: "string", default: "7" },
    "max-pages": { type: "string", default: "300" },
    // Per thread, page 1 (title and opening post) included; long match threads would otherwise take the whole budget.
    "thread-pages": { type: "string", default: "10" },
    home: { type: "string", default: join(homedir(), ".cache", "lets-tag-seed") },
    pids: { type: "string" },
  },
});

const PER_PAGE = 20;
// At 20 floors a page, 25 s per page stays under one install's hourly reply limit (server/src/app.ts LIMITS.observeRepliesPerToken).
const PAUSE_MS = 25_000;
// Views wait DELAY_MS (lib/queue.ts) before upload; a queue this long means uploads are failing, so reading more would only drop
// views off the end of the extension's queue (lib/queue.ts MAX_QUEUE).
const QUEUE_HIGH = 100;
const BACKPRESSURE_MAX_MS = 30 * 60_000;
// Consecutive pages that did not load as NGA pages: after this many, wait 30 minutes, doubling, and give up after the
// third wait, leaving the run to be resumed later.
const FAILURES_BEFORE_COOLDOWN = 3;
const COOLDOWN_MS = 30 * 60_000;
const COOLDOWNS_MAX = 3;

interface State {
  server: string;
  /** `${tid}:${page}` of full pages read, with the oldest reply time on them (unix seconds); no uids or text. */
  done: Record<string, number>;
  /** Reply count of each thread when it was last read through; an unchanged count means nothing new to read. */
  threads: Record<string, number>;
  /** Rebuilding the list after a quorum check can request the same replies again. */
  listRevision?: string;
  covered: Record<string, [number, number][]>;
  /** The earliest `--days` cutoff a board sweep used (unix seconds): pages in `done` hold no replies before it. */
  since?: number;
}

type Outcome = { kind: "ok"; obs: ThreadObservation } | { kind: "empty" } | { kind: "failed"; why: string };

class Stop extends Error {}

const boards = opt.boards.split(",").map(Number);
const since = Math.floor(Date.now() / 1000) - Number(opt.days) * 86_400;
const maxPages = Number(opt["max-pages"]);
const threadPages = Number(opt["thread-pages"]);
const statePath = join(opt.home, "state.json");
mkdirSync(opt.home, { recursive: true });
const state: State = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { server: opt.server, done: {}, threads: {}, covered: {} };
if (state.server !== opt.server) throw new Error(`${statePath} belongs to ${state.server}; use another --home for ${opt.server}`);
if (opt.pids) {
  const { dev, ino, mtimeNs } = statSync(opt.pids, { bigint: true });
  const revision = `${dev}:${ino}:${mtimeNs}`;
  if (state.listRevision !== revision) {
    state.listRevision = revision;
    state.covered = {};
  }
} else {
  if (state.since !== undefined && since < state.since)
    throw new Error(`${statePath} read replies back to ${new Date(state.since * 1000).toISOString()} only; use another --home to go further back`);
  state.since ??= since;
}
const save = () => writeFileSync(statePath, JSON.stringify(state));

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const counts = { ok: 0, empty: 0, failed: 0, skipped: 0, unchanged: 0, replies: 0, truncated: 0, unread: 0 };
let loads = 0;
let failures = 0;
let cooldowns = 0;
let installId: string | undefined;

async function queue(s: Session): Promise<{ key: string; viewed: number; obs: ThreadObservation }[]> {
  return (await storageGet(s.sw, "queue")) ?? [];
}

async function noteInstall(s: Session): Promise<void> {
  const token: string | null = await storageGet(s.sw, "token");
  const id = token?.split(".")[0]; // the token is `<id>.<hmac>`; only the id is printed
  if (id && id !== installId) console.log(`install id: ${id}${installId ? ` (was ${installId}: the server dropped the old token)` : ""}`);
  installId = id ?? installId;
}

// With collection switched off the extension queues nothing, and every thread would count as read with nothing on it.
async function stopIfCollectOff(s: Session): Promise<void> {
  if ((await storageGet(s.sw, "lastLookup"))?.collect === false) throw new Stop("the server has collection switched off");
}

/** Waits before each load: the steady pause, then for the upload queue to drain if uploads are failing. */
async function pace(s: Session): Promise<void> {
  if (loads >= maxPages) throw new Stop(`reached --max-pages ${maxPages}`);
  await stopIfCollectOff(s);
  await sleep(PAUSE_MS);
  const start = Date.now();
  while ((await queue(s)).length >= QUEUE_HIGH) {
    if (Date.now() - start > BACKPRESSURE_MAX_MS) throw new Stop(`upload queue stayed at ${QUEUE_HIGH}+ for 30 minutes; is the server up?`);
    await sleep(60_000);
  }
  await noteInstall(s);
  loads++;
}

async function failed(why: string): Promise<void> {
  counts.failed++;
  if (++failures < FAILURES_BEFORE_COOLDOWN) return;
  if (cooldowns === COOLDOWNS_MAX) throw new Stop(`${failures} failed loads in a row after ${COOLDOWNS_MAX} cooldowns (last: ${why})`);
  const ms = COOLDOWN_MS * 2 ** cooldowns++;
  console.log(`${failures} failed loads in a row (last: ${why}); cooling down ${ms / 60_000} minutes`);
  await sleep(ms);
}

interface Thread {
  tid: number;
  replies: number;
  pages: number;
}

/** The board's threads with a reply since `since`, newest first, one list page at a time until a page has none. */
async function* activeThreads(page: Page, s: Session, fid: number): AsyncGenerator<Thread[]> {
  for (let lp = 1; ; lp++) {
    await pace(s);
    let rows: { tid: number; fid: number; last: number; replies: number }[];
    try {
      await page.goto(`https://ngabbs.com/thread.php?fid=${fid}&page=${lp}`);
      // NGA answers a guest's first request with a 403 page whose script sets a cookie and reloads.
      await page.waitForSelector("tr.topicrow", { timeout: 30_000 });
      // commonui.topicArg.data[i]: [7] fid, [8] tid, [13] last reply (unix seconds), [14] reply count.
      rows = await page.evaluate(() =>
        Object.values((window as any).commonui?.topicArg?.data ?? {}).map((d: any) => ({ tid: Number(d[8]), fid: Number(d[7]), last: Number(d[13]), replies: Number(d[14]) })),
      );
    } catch (e) {
      await failed(`list ${fid}:${lp}: ${String(e).split("\n")[0]}`);
      lp--; // retry the same list page
      continue;
    }
    failures = 0;
    const active = rows.filter((r) => r.last >= since);
    const wanted = active.filter((r) => BOARDS.has(r.fid) && Number.isInteger(r.replies));
    console.log(`fid ${fid} list page ${lp}: ${rows.length} threads, ${active.length} active, ${wanted.length} on our boards`);
    // Pinned threads keep their place whatever their last reply; the rest are ordered by it.
    if (active.length === 0) return;
    yield wanted.map((r) => ({ tid: r.tid, replies: r.replies, pages: Math.ceil((r.replies + 1) / PER_PAGE) }));
  }
}

/** Loads a page of thread `tid` and waits for the view the extension queues from this load. */
async function read(page: Page, s: Session, tid: number, url: string): Promise<Outcome> {
  await pace(s);
  const start = Date.now();
  try {
    await page.goto(url);
    while (Date.now() < start + 30_000) {
      const q = (await queue(s)).find((x) => x.obs.tid === tid && x.viewed >= start);
      if (q) {
        if (!opt.pids) await dropQueuedRepliesBefore(s.sw, q.key, q.viewed, since);
        return { kind: "ok", obs: q.obs };
      }
      await page.waitForTimeout(1000);
    }
    await stopIfCollectOff(s); // switched off during the wait
    // An NGA thread page that queued nothing: anonymous or opening-post-only floors, or a thread moved off our boards.
    const isThread = await page.evaluate(() => Boolean((window as any).commonui?.postArg?.data));
    return isThread ? { kind: "empty" } : { kind: "failed", why: `${url}: not a thread page (${await page.title()})` };
  } catch (e) {
    if (e instanceof Stop) throw e;
    return { kind: "failed", why: `${url}: ${String(e).split("\n")[0]}` };
  }
}

const oldest = (obs: ThreadObservation) => Math.min(...obs.replies.map((r) => r.postdate));

/** Loads one thread page and records what it gave; a full page is final, the last page gains replies and is read again. */
async function visit(page: Page, s: Session, tid: number, url: string): Promise<Outcome> {
  const o = await read(page, s, tid, url);
  if (o.kind === "failed") {
    await failed(o.why);
    return o;
  }
  failures = 0;
  if (o.kind === "empty") {
    counts.empty++;
    return o;
  }
  counts.ok++;
  counts.replies += o.obs.replies.length;
  if (o.obs.page < o.obs.pages_total) {
    state.done[`${tid}:${o.obs.page}`] = oldest(o.obs);
    save();
  }
  console.log(`${tid}:${o.obs.page}: ${o.obs.replies.length} replies (${loads} loads, ${counts.replies} replies so far)`);
  return o;
}

const threadUrl = (tid: number, pg: number) => `https://ngabbs.com/read.php?tid=${tid}&page=${pg}`;

/** Reads a thread's pages from the newest back to the first one holding a reply older than `since`, then page 1. */
async function seedThread(page: Page, s: Session, t: Thread): Promise<void> {
  if (state.threads[t.tid] === t.replies) {
    counts.unchanged++;
    return;
  }
  let budget = threadPages - 1; // one load stays for page 1
  let cut = false;
  for (let pg = t.pages; pg > 1; pg--) {
    let first = state.done[`${t.tid}:${pg}`];
    if (first !== undefined) counts.skipped++;
    else {
      if (budget-- === 0) {
        cut = true;
        counts.truncated++;
        console.log(`${t.tid}: stopped after ${threadPages - 1} recent pages of ${t.pages}`);
        break;
      }
      const o = await visit(page, s, t.tid, threadUrl(t.tid, pg));
      if (o.kind === "failed") return; // a deleted or hidden thread fails on every page
      if (o.kind === "empty") continue;
      first = oldest(o.obs);
    }
    if (first < since) break;
  }
  if (`${t.tid}:1` in state.done) counts.skipped++;
  else if ((await visit(page, s, t.tid, threadUrl(t.tid, 1))).kind === "failed") return;
  if (cut) return; // pages left unread: a run with a higher --thread-pages reads them
  state.threads[t.tid] = t.replies;
  save();
}

/** Reads the page holding each listed reply, which `read.php?pid=&to=1` redirects to, once per page. */
async function seedReplies(page: Page, s: Session, list: { tid: number; pid: number }[]): Promise<void> {
  const byThread = new Map<number, number[]>();
  for (const { tid, pid } of list) byThread.set(tid, [...(byThread.get(tid) ?? []), pid]);
  for (const [tid, pids] of byThread) {
    seen.add(tid);
    const ranges = (state.covered[tid] ??= []);
    const sorted = pids.sort((a, b) => a - b);
    for (const [i, pid] of sorted.entries()) {
      if (ranges.some(([lo, hi]) => lo <= pid && pid <= hi)) {
        counts.skipped++;
        continue;
      }
      const o = await visit(page, s, tid, `https://ngabbs.com/read.php?pid=${pid}&to=1`);
      if (o.kind === "failed") {
        // A deleted or hidden thread fails on every page; its replies stay unread, for the next run to try again.
        counts.unread += sorted.slice(i).filter((p) => !ranges.some(([lo, hi]) => lo <= p && p <= hi)).length;
        break;
      }
      // Pids grow with posting time, so the page holds every pid between its first and last reply.
      const onPage = o.kind === "ok" ? o.obs.replies.map((r) => r.pid).filter((p) => p > 0) : [];
      ranges.push([Math.min(pid, ...onPage), Math.max(pid, ...onPage)]);
      save();
    }
  }
}

buildExtension(opt.server, "seed");
const s = await launch(undefined, "seed", join(opt.home, "profile"));
await agreeToContribute(s);
const page = await s.context.newPage();
const seen = new Set<number>(); // a sub-board's threads also show in its parent board's list
let stopped = opt.pids ? "every listed reply tried" : "every active thread read";
try {
  if (opt.pids) await seedReplies(page, s, JSON.parse(readFileSync(opt.pids, "utf8")));
  // One list page of each board in turn, so --max-pages spreads over the boards instead of ending in the first.
  let lists = opt.pids ? [] : boards.map((fid) => activeThreads(page, s, fid));
  while (lists.length) {
    const more = [];
    for (const list of lists) {
      const next = await list.next();
      if (next.done) continue;
      more.push(list);
      for (const t of next.value) {
        if (seen.has(t.tid)) continue;
        seen.add(t.tid);
        await seedThread(page, s, t);
      }
    }
    lists = more;
  }
} catch (e) {
  if (!(e instanceof Stop)) throw e;
  stopped = e.message;
}
try {
  // The remaining views would upload only after their delay; send them on the next flush instead.
  await makeQueueDue(s.sw);
  const deadline = Date.now() + 20 * 60_000;
  while ((await queue(s)).length && Date.now() < deadline) await page.waitForTimeout(10_000);
  await noteInstall(s);
  const c = counts;
  console.log(
    `done (${stopped}): ${seen.size} threads (${c.unchanged} unchanged since last run), ${loads} loads; pages ${c.ok} read, ${c.empty} empty, ${c.failed} failed, ${c.skipped} skipped as already read; ` +
      `${c.truncated} threads cut at --thread-pages; ${c.unread} listed replies unread in threads that failed; ${c.replies} replies; ${(await queue(s)).length} pages still queued; install id ${installId ?? "none yet"}`,
  );
} finally {
  await s.close();
}
