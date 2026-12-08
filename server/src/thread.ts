import type { HotReply, ThreadHot } from "@lets-tag/shared";
import { top, YES } from "./answers.ts";
import type { Quorum } from "./config.ts";
import type { Db } from "./db/client.ts";
import { hotRows, threadContexts, type HotRow } from "./db/queries/threads.ts";

/**
 * One hot floor as the card shows it: `toward_op` and `side` only at probability ≥ YES, otherwise null (申请中译中).
 * `classified` stays false until every question this floor needs has an answer, or can no longer get one.
 */
export function hotReply(row: HotRow, claim: boolean | null): HotReply {
  const base = { pid: row.pid, seen: true, image_only: row.imageOnly, toward_op: null, side: null };
  if (row.imageOnly || row.nothingToClassify) return { ...base, classified: true };
  const j = row.classification;
  if (!j) return { ...base, classified: row.textGone };
  if (claim === null && !row.textGone) return { ...base, classified: false };

  // Ties go to the earlier candidate: the reply's own mentions come first.
  let side: HotReply["side"] = null;
  let best = 0;
  for (const c of j.candidates) {
    const ps = j.answers.stances[c.key]?.support ?? 0;
    const po = j.answers.stances[c.key]?.oppose ?? 0;
    const p = Math.max(ps, po);
    if (p >= YES && p > best) {
      best = p;
      side = { name: c.name, dir: ps >= po ? 1 : -1 };
    }
  }

  let shown: HotReply["toward_op"] = null;
  if (claim) {
    const t = top(j.answers.towardOp);
    if (t.p >= YES && (t.option === "agree" || t.option === "disagree")) shown = t.option;
  }
  return { ...base, toward_op: shown, side, classified: true };
}

/**
 * The hot replies a reader's first page lists, in the reader's order, as classified here. A reply whose version in this
 * thread's hot reply box has not reached quorum is not `seen`.
 */
export async function threadHot(db: Db, quorum: Quorum, tid: number, pids: number[], glossaryVer: string): Promise<ThreadHot> {
  const ctx = (await threadContexts(db, quorum, [tid])).get(tid);
  const claim = ctx && ctx.pClaim !== null ? ctx.pClaim >= YES : null;
  const byPid = new Map((await hotRows(db, quorum, tid, pids, ctx?.subjectHash ?? null, glossaryVer)).map((r) => [r.pid, r]));
  return {
    tid,
    title_has_claim: claim,
    hot: pids.map((pid) => {
      const r = byPid.get(pid);
      return r ? hotReply(r, claim) : { pid, seen: false, image_only: false, toward_op: null, side: null, classified: false };
    }),
  };
}
