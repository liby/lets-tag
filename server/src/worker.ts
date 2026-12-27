import { AnswerError } from "./answers.ts";
import { classifierRank, classifiersAtLeast } from "./classifiers.ts";
import type { Quorum } from "./config.ts";
import { loggable, type Db } from "./db/client.ts";
import { optedOutAmong, withdrawnContexts } from "./db/queries/installs.ts";
import {
  addHotClassification,
  addClassification,
  addSkipped,
  addTitleClassification,
  confirmTerms,
  dropRequest,
  pendingHot,
  pendingReplies,
  pendingTitles,
  reserveRequest,
  settleRequest,
  spent,
  type Budget,
  type PendingReply,
  type Scope,
  type Versions,
} from "./db/queries/classifications.ts";
import { threadContexts, threadFloors, type ThreadContext } from "./db/queries/threads.ts";
import type { Glossary } from "./glossary.ts";
import { ClassifierHttpError, type OnlineClassifier } from "./claude.ts";
import { HOT_PROMPT_VER, parseHot, parseReplies, parseTitle, PROMPT_VER, render } from "./prompt.ts";
import { hotSlice, MAX_TARGETS, replySlice, sliceAuthors, sliceContext, targetOf, titleSlice, type FloorRow, type Slice, type ThreadHead } from "./slice.ts";

const CONCURRENCY = 4;
/** Windows of pending replies, each enough for `limit` slices, looked through per pass: many are skipped or confirmed without asking. */
const MAX_WINDOWS = 5;
const ATTEMPTS = 3;
const RETRY_BASE_MS = 2000;
/** After the retries fail, the item is skipped for a while that doubles per failure, up to the maximum. */
const FAILURE_BASE_MS = 60_000;
const FAILURE_MAX_MS = 86_400_000;

export interface WorkerDeps {
  db: Db;
  quorum: Quorum;
  glossary: Glossary;
  classifier: OnlineClassifier;
  budget?: Budget;
  sleep?: (ms: number) => Promise<void>;
  log?: (msg: string) => void;
}

/** A spending cap (rolling day or calendar month) is reached: the item is left for a later pass, not counted as a failure. */
class BudgetSpent extends Error {}

/** An author in the slice opted out after it was built: it is rebuilt without them next pass. */
class AuthorOptedOut extends Error {}

function retryable(e: unknown): boolean {
  if (e instanceof ClassifierHttpError) return e.status === 429 || e.status >= 500;
  return e instanceof TypeError || (e instanceof DOMException && e.name === "TimeoutError");
}

export async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]!);
    }),
  );
}

/** Map.groupBy, which the es2023 target does not type. */
export function groupBy<T, K>(items: T[], key: (x: T) => K): Map<K, T[]> {
  const out = new Map<K, T[]>();
  for (const x of items) {
    const list = out.get(key(x));
    if (list) list.push(x);
    else out.set(key(x), [x]);
  }
  return out;
}

export const headOf = (tid: number, t: ThreadContext): ThreadHead | null =>
  t.subject !== null && t.subjectHash !== null ? { tid, fid: t.fid, subject: t.subject, subjectHash: t.subjectHash, opExcerpt: t.opExcerpt, opUids: t.opUids } : null;

const failureKey = (kind: string, ids: (number | string)[]) => `${kind}:${ids.join(":")}`;

export class Worker {
  private failures = new Map<string, { count: number; until: number; ids: (number | string)[] }>();
  private sleep: (ms: number) => Promise<void>;
  private log: (msg: string) => void;
  private deps: WorkerDeps;
  private versions: Versions;
  private atLeast: string[];
  private withdrawals = 0;

  constructor(deps: WorkerDeps) {
    this.deps = deps;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.log = deps.log ?? ((msg) => console.log(msg));
    this.versions = { classifier: deps.classifier.id, promptVer: PROMPT_VER, glossaryVer: deps.glossary.version };
    if (classifierRank(deps.classifier.id) < 0) throw new Error(`${deps.classifier.id} is not in classifiers.ts CLASSIFIERS`);
    this.atLeast = classifiersAtLeast(deps.classifier.id);
  }

  private async withinBudget(): Promise<boolean> {
    const { db, budget, classifier } = this.deps;
    if (!budget) return true;
    const s = await spent(db, classifier.id);
    return !(budget.dailyUsd !== undefined && s.day >= budget.dailyUsd) && !(budget.monthlyUsd !== undefined && s.month >= budget.monthlyUsd);
  }

  /**
   * Sends `s`, retrying transient errors, and returns its output as `read` takes it. Each attempt is recorded at the
   * most it can cost before it is sent, within the budget, and then at what it cost, answered or not; an attempt whose
   * outcome is unknown stays at its most. Authors can opt out while a slice waits, so those it shows are checked last
   * before each attempt.
   */
  private async ask<T>(s: Slice, read: (output: unknown) => T): Promise<{ parsed: T; model: string }> {
    const { db, classifier, budget = {} } = this.deps;
    const r = render(s, null);
    const authors = sliceAuthors(s);
    const context = sliceContext(s);
    for (let attempt = 1; ; attempt++) {
      const id = await reserveRequest(db, classifier.id, classifier.maxUsd(r), budget);
      if (id === null) throw new BudgetSpent();
      try {
        // A sibling can detect a newly attributed author while this request still has an older result.
        let before;
        do {
          before = this.withdrawals;
          if ((await withdrawnContexts(db, [context])).length || (await optedOutAmong(db, authors)).size) {
            this.withdrawals++;
            throw new AuthorOptedOut();
          }
        } while (before !== this.withdrawals);
      } catch (e) {
        // Nothing has been dispatched, even if the database check itself failed.
        await dropRequest(db, id);
        throw e;
      }
      try {
        const answer = await classifier.ask(r);
        await settleRequest(db, id, answer.usage);
        if (answer.output === null) throw new AnswerError("no complete JSON answer");
        return { parsed: read(answer.output), model: answer.model };
      } catch (e) {
        // The API bills no error response; a timeout or a lost connection may have been billed.
        if (e instanceof ClassifierHttpError) await dropRequest(db, id);
        if (attempt >= ATTEMPTS || !retryable(e)) throw e;
      }
      await this.sleep(RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }

  /** Ids of `kind` items still backing off, excluded from the queries so they don't take the batch. */
  private blocked<T extends (number | string)[]>(kind: string): T[] {
    const t = Date.now();
    return [...this.failures].filter(([k, f]) => f.until > t && k.startsWith(`${kind}:`)).map(([, f]) => f.ids as T);
  }

  private fail(kind: string, ids: (number | string)[], why: string): void {
    const key = failureKey(kind, ids);
    const count = (this.failures.get(key)?.count ?? 0) + 1;
    this.failures.set(key, { count, until: Date.now() + Math.min(FAILURE_BASE_MS * 2 ** (count - 1), FAILURE_MAX_MS), ids });
    this.log(`${this.deps.classifier.id} failed for ${key} (${count}x): ${why}`);
  }

  /**
   * Runs `fn`, which returns the items of `items` it got no usable answer for: those back off, the rest are cleared.
   * A failure after the retries backs off every item.
   */
  private async guarded(kind: string, items: (number | string)[][], fn: () => Promise<{ ids: (number | string)[]; why: string }[]>): Promise<void> {
    let rejected;
    try {
      rejected = await fn();
    } catch (e) {
      if (e instanceof BudgetSpent || e instanceof AuthorOptedOut) return;
      for (const ids of items) this.fail(kind, ids, loggable(e));
      return;
    }
    const failed = new Set(rejected.map((r) => failureKey(kind, r.ids)));
    for (const ids of items) if (!failed.has(failureKey(kind, ids))) this.failures.delete(failureKey(kind, ids));
    for (const r of rejected) this.fail(kind, r.ids, r.why);
  }

  /**
   * One pass over pending work, within the budget: titles, then NGA's hot replies, then replies that name a
   * glossary entity, then replies classified under an older prompt that took a side. Returns how many requests
   * succeeded.
   */
  async runOnce(limit = 40): Promise<number> {
    if (!(await this.withinBudget())) return 0;
    let done = 0;
    done += await this.titles(limit);
    done += await this.hot(limit);
    const replies = await this.replies("pending", limit);
    done += replies;
    if (replies < limit) done += await this.replies("reclassifyText", limit - replies);
    return done;
  }

  private async titles(limit: number): Promise<number> {
    const { db, quorum, glossary } = this.deps;
    const v = { ...this.versions, promptVer: HOT_PROMPT_VER };
    let done = 0;
    const titles = await pendingTitles(db, quorum, v, this.blocked("title"), limit);
    const ctx = await threadContexts(db, quorum, titles.map((t) => t.tid));
    await pool(titles, CONCURRENCY, async (t) => {
      const c = ctx.get(t.tid);
      const head = c && headOf(t.tid, c);
      if (!head || head.subjectHash !== t.contentHash) return;
      await this.guarded("title", [[t.tid, t.contentHash]], async () => {
        const { parsed, model } = await this.ask(titleSlice(glossary, head), parseTitle);
        await addTitleClassification(db, { tid: t.tid, contentHash: t.contentHash, classifier: v.classifier, promptVer: v.promptVer, model, pClaim: parsed });
        done++;
        return [];
      });
    });
    return done;
  }

  /** Hot replies. A new title, prompt or glossary asks again: the title picks the candidates and explains the reply. */
  private async hot(limit: number): Promise<number> {
    const { db, quorum, glossary } = this.deps;
    const v = { ...this.versions, promptVer: HOT_PROMPT_VER };
    let done = 0;
    const hot = await pendingHot(db, quorum, v, this.blocked("hot"), limit * MAX_TARGETS);
    const ctx = await threadContexts(db, quorum, [...new Set(hot.map((h) => h.tid))]);
    const byTid = groupBy(hot, (h) => h.tid);
    const slices = [...byTid].flatMap(([tid, hs]) => {
      const c = ctx.get(tid);
      const head = c && headOf(tid, c);
      if (!head) return [];
      const out = [];
      for (let i = 0; i < hs.length; i += MAX_TARGETS) out.push({ head, hs: hs.slice(i, i + MAX_TARGETS) });
      return out;
    });
    await pool(slices.slice(0, limit), CONCURRENCY, async ({ head, hs }) => {
      const items = hs.map((h) => [h.tid, h.pid, h.contentHash]);
      await this.guarded("hot", items, async () => {
        const s = hotSlice(glossary, head, hs);
        const { parsed, model } = await this.ask(s, (o) => parseHot(s, o));
        for (const j of parsed.classified) {
          const t = s.floors.find((f) => f.target!.pid === j.pid)!.target!;
          await addHotClassification(db, { tid: head.tid, pid: t.pid, contentHash: t.contentHash, subjectHash: head.subjectHash }, { ...v, model }, t.candidates, j.answers);
        }
        done++;
        return parsed.rejected.map((r) => ({ ids: [head.tid, r.pid, hs.find((h) => h.pid === r.pid)!.contentHash], why: r.reason }));
      });
    });
    return done;
  }

  private async replies(scope: "pending" | "reclassifyText", limit: number): Promise<number> {
    const { db, quorum, glossary } = this.deps;
    const v = this.versions;
    const slices = await replyWork({ db, quorum, glossary }, v, this.atLeast, scope, this.blocked<[number, string]>("reply"), limit);
    let done = 0;
    await pool(slices, CONCURRENCY, async (s) => {
      const targets = s.floors.flatMap((f) => (f.target ? [f.target] : []));
      const items = targets.map((t) => [t.pid, t.contentHash]);
      await this.guarded("reply", items, async () => {
        const { parsed, model } = await this.ask(s, (o) => parseReplies(s, o, null));
        for (const j of parsed.classified) {
          const t = s.floors.find((f) => f.target?.pid === j.pid)!.target!;
          await addClassification(db, { ...v, model }, { ...j, termsHash: t.termsHash, candidates: t.candidates });
        }
        done++;
        return parsed.rejected.map((r) => ({ ids: [r.pid, targets.find((t) => t.pid === r.pid)!.contentHash], why: r.reason }));
      });
    });
    return done;
  }
}

/**
 * Up to `limit` slices of `scope` replies for classifier `v.classifier`, most active authors first, as both the online
 * worker and the operator API hand them out. Looks through windows of pending replies: one naming no glossary entity is
 * recorded as skipped, and one whose candidates and glossary entries are unchanged since an earlier classification is
 * confirmed, so the next window moves past both without asking.
 */
export async function replyWork(
  deps: Pick<WorkerDeps, "db" | "quorum" | "glossary">,
  v: Versions,
  atLeast: string[],
  scope: Scope,
  exclude: [number, string][],
  limit: number,
  authors?: number,
): Promise<Slice[]> {
  const { db, quorum, glossary } = deps;
  const want = limit * MAX_TARGETS;
  const picked: PendingReply[] = [];
  const ctx = new Map<number, ThreadContext>();
  const floors = new Map<number, FloorRow[]>();
  const waiting: [number, string][] = [];
  for (let windows = 0; picked.length < want && windows < MAX_WINDOWS; ) {
    const seen = [...exclude, ...waiting, ...picked.map((p): [number, string] => [p.pid, p.contentHash])];
    const pending = await pendingReplies(db, quorum, v, atLeast, scope, seen, want, authors);
    if (pending.length === 0) break;
    const waited = waiting.length;
    const tids = [...new Set(pending.map((p) => p.tid))].filter((t) => !ctx.has(t));
    const [contexts, threadRows] = await Promise.all([threadContexts(db, quorum, tids), threadFloors(db, quorum, tids)]);
    for (const [tid, c] of contexts) ctx.set(tid, c);
    for (const [tid, fs] of threadRows) floors.set(tid, fs);
    const skipped: PendingReply[] = [];
    const fresh: (PendingReply & { termsHash: string })[] = [];
    for (const p of pending) {
      const c = ctx.get(p.tid);
      const head = c && headOf(p.tid, c);
      const row = floors.get(p.tid)?.find((f) => f.pid === p.pid && f.contentHash === p.contentHash);
      if (!head || !row) continue;
      const t = targetOf(glossary, head.subject, row);
      // A quote hidden for an opt-out may hold the only name, and skipping would delete the classifications made with
      // it; or its pictures, which the images queue asks a classifier to see. Such a reply waits for the quote to come
      // back.
      if (row.quoteHidden && (t.candidates.length === 0 || scope === "images")) waiting.push([p.pid, p.contentHash]);
      else if (t.candidates.length === 0) skipped.push(p);
      else fresh.push({ ...p, termsHash: t.termsHash });
    }
    await addSkipped(db, skipped, v.glossaryVer);
    const confirmed = scope === "pending" || scope === "images" ? await confirmTerms(db, fresh, v.glossaryVer, atLeast, scope === "images") : new Set<string>();
    picked.push(...fresh.filter((p) => !confirmed.has(`${p.pid}:${p.contentHash}`)));
    if (pending.length < want) break;
    // Skips and confirmations are stored, so the next request starts past them; waiting replies are not, and a window
    // of nothing else does not count, or enough of them would hide the rest of the queue from every request.
    if (waiting.length - waited < pending.length) windows++;
  }

  const slices: Slice[] = [];
  for (const [tid, ps] of groupBy(picked.slice(0, want), (p) => p.tid)) {
    const head = headOf(tid, ctx.get(tid)!)!;
    const rows = floors.get(tid)!;
    const targets = ps.map((p) => rows.find((r) => r.pid === p.pid)!);
    for (let i = 0; i < targets.length; i += MAX_TARGETS) slices.push(replySlice(glossary, head, rows, targets.slice(i, i + MAX_TARGETS)));
  }
  return slices.slice(0, limit);
}
