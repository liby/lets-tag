import { DISPUTE_INSTALLS, type UserCard } from "@lets-tag/shared";
import { and, count, desc, eq, gt, gte, inArray, isNotNull, lt, ne, sql } from "drizzle-orm";
import type { ReplyRow } from "../../aggregate.ts";
import { effective, type Override, type StoredClassification } from "../../answers.ts";
import type { Quorum } from "../../config.ts";
import type { Glossary } from "../../glossary.ts";
import type { Slice } from "../../slice.ts";
import { REPLY_PROMPTS } from "../../prompt.ts";
import type { Db, Tx } from "../client.ts";
import { classifications, feedback, optouts, overrides, posts, tableVersions, userCards, userNames } from "../schema.ts";
import { singleReplies } from "./threads.ts";
import { listedRank } from "./classifications.ts";
import { optedOutAmong } from "./installs.ts";
import { postWinners, reached } from "./observations.ts";

/**
 * Quorum-reached replies dated from `sinceSec` on, each with what aggregation reads of it (answers.ts `effective`): its
 * override, over each listed classifier's newest classification, preferring glossary `glossaryVer`, then `REPLY_PROMPTS` in order.
 */
export async function replyRows(db: Db | Tx, quorum: Quorum, sinceSec: number, glossaryVer: string, uids?: number[]): Promise<(ReplyRow & { contentHash: string })[]> {
  // The date filter applies to the winner: filtering versions first would let another version win.
  const v = postWinners(
    db
      .selectDistinctOn([posts.pid], {
        pid: posts.pid,
        contentHash: posts.contentHash,
        tid: posts.tid,
        uid: posts.uid,
        postdate: posts.postdate,
        textHash: posts.textHash,
        hasImage: posts.hasImage,
      })
      .from(posts)
      .$dynamic(),
    quorum,
  ).as("v");
  const included = and(gte(v.postdate, new Date(sinceSec * 1000)), uids && inArray(v.uid, uids));
  const rows = await db
    .select({ pid: v.pid, contentHash: v.contentHash, tid: v.tid, uid: v.uid, postdate: v.postdate, textHash: v.textHash, hasImage: v.hasImage })
    .from(v)
    .where(included);
  const key = (pid: number, contentHash: string) => `${pid}:${contentHash}`;
  const classified = new Map<string, StoredClassification[]>();
  const js = await db
    .selectDistinctOn([classifications.pid, classifications.contentHash, classifications.classifier], {
      pid: classifications.pid,
      contentHash: classifications.contentHash,
      classifier: classifications.classifier,
      promptVer: classifications.promptVer,
      candidates: classifications.candidates,
      answers: classifications.answers,
      imagesSeen: classifications.imagesSeen,
    })
    .from(classifications)
    .innerJoin(v, and(eq(classifications.pid, v.pid), eq(classifications.contentHash, v.contentHash)))
    .where(and(isNotNull(listedRank(classifications.classifier)), included))
    // A glossary change undone leaves the classification under the restored glossary current but no longer the latest.
    .orderBy(
      classifications.pid, classifications.contentHash, classifications.classifier,
      desc(sql`${classifications.glossaryVer} = ${glossaryVer}`),
      ...REPLY_PROMPTS.map((v) => desc(sql`${classifications.promptVer} = ${v}`)),
      desc(classifications.createdAt),
    );
  for (const { pid, contentHash, ...j } of js) {
    const list = classified.get(key(pid, contentHash)) ?? [];
    classified.set(key(pid, contentHash), list);
    list.push(j);
  }
  const os = await db
    .select({ pid: overrides.pid, contentHash: overrides.contentHash, stances: overrides.stances, purpose: overrides.purpose, sarcasm: overrides.sarcasm })
    .from(overrides)
    .innerJoin(v, and(eq(overrides.pid, v.pid), eq(overrides.contentHash, v.contentHash)))
    .where(included);
  const overridden = new Map<string, Override>(os.map(({ pid, contentHash, ...o }) => [key(pid, contentHash), o]));
  return rows.map(({ postdate, contentHash, ...r }) => ({
    ...r,
    contentHash,
    postdate: postdate.getTime() / 1000,
    classification: effective(classified.get(key(r.pid, contentHash)) ?? [], overridden.get(key(r.pid, contentHash)) ?? null, REPLY_PROMPTS),
  }));
}

/** `${uid}\u0000${label}` pairs that at least `installs` installs reported. */
export async function disputedLabels(db: Db | Tx, installs: number): Promise<Set<string>> {
  const rows = await db
    .select({ uid: feedback.uid, label: feedback.label })
    .from(feedback)
    .groupBy(feedback.uid, feedback.label)
    .having(gte(count(), installs));
  return new Set(rows.map((r) => `${r.uid}\u0000${r.label}`));
}

export function auditSnapshot(db: Db, quorum: Quorum, sinceSec: number, glossaryVer: string, uids: number[] | "all", sample?: { pids: Set<number>; glossary: Glossary }) {
  return db.transaction(async (tx) => {
    const selected = await replyRows(tx, quorum, sinceSec, glossaryVer, uids === "all" ? undefined : uids);
    const ids = [...new Set(selected.map((r) => r.uid))];
    const hidden = await optedOutAmong(tx, ids);
    const visible = ids.filter((uid) => !hidden.has(uid));
    const names = await tx.select({ uid: userNames.uid, qualified: reached(userNames, quorum) })
      .from(userNames).where(inArray(userNames.uid, visible));
    const rows = selected.filter(r => !hidden.has(r.uid));
    const slices = sample
      ? await singleReplies(tx, quorum, sample.glossary, rows.filter(r => sample.pids.has(r.pid)))
      : new Map<number, Slice>();
    return {
      rows, slices,
      disputed: await disputedLabels(tx, DISPUTE_INSTALLS),
      hidden,
      seen: new Set(names.map((n) => n.uid)),
      qualified: new Set(names.filter((n) => n.qualified).map((n) => n.uid)),
    };
  }, { accessMode: "read only", isolationLevel: "repeatable read" });
}

export async function optedOutUids(db: Db, nowSec: number): Promise<Set<number>> {
  const rows = await db.select({ uid: optouts.uid }).from(optouts).where(gt(optouts.expiresAt, new Date(nowSec * 1000)));
  return new Set(rows.map((r) => r.uid));
}

export async function currentCards(db: Db): Promise<{ uid: number; card: UserCard }[]> {
  return db.select().from(userCards);
}

export function qualifiedNames(db: Db, quorum: Quorum) {
  // Observers are newest first. The first trusted observer or the nth distinct one confirms the name, whichever comes first.
  const positions = [sql`${quorum.n}::int`, ...quorum.trusted.map((id) => sql`array_position(${userNames.observers}, ${id})`)];
  const confirmedAt = sql`${userNames.observedAt}[least(${sql.join(positions, sql`, `)})]`;
  return db
    .select({ uid: userNames.uid, name: userNames.name, lastSeen: userNames.lastSeen })
    .from(userNames)
    .where(reached(userNames, quorum))
    .orderBy(userNames.uid, desc(confirmedAt), userNames.name);
}

export interface Version {
  version: string;
  generatedAt: number; // unix seconds
  collect: boolean;
}

export async function latestVersion(db: Db): Promise<Version | null> {
  const [v] = await db.select().from(tableVersions).orderBy(desc(tableVersions.version)).limit(1);
  return v ? { ...v, generatedAt: v.generatedAt.getTime() / 1000 } : null;
}

const INSERT_CHUNK = 2000;

export async function publish(db: Db, v: Version, changes: { uid: number; card: UserCard | null }[], pruneBeforeSec: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(tableVersions).values({ ...v, generatedAt: new Date(v.generatedAt * 1000) });
    for (let i = 0; i < changes.length; i += INSERT_CHUNK) {
      const chunk = changes.slice(i, i + INSERT_CHUNK);
      const kept = chunk.flatMap((c) => (c.card ? [{ uid: c.uid, card: c.card }] : []));
      if (kept.length) await tx.insert(userCards).values(kept).onConflictDoUpdate({ target: userCards.uid, set: { card: sql`excluded.card` } });
      const removed = chunk.filter((c) => !c.card).map((c) => c.uid);
      if (removed.length) await tx.delete(userCards).where(inArray(userCards.uid, removed));
    }
    await tx.delete(tableVersions).where(and(lt(tableVersions.generatedAt, new Date(pruneBeforeSec * 1000)), ne(tableVersions.version, v.version)));
  });
}
