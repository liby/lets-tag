import type { UserCard } from "@lets-tag/shared";
import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, lt, lte, ne, sql } from "drizzle-orm";
import type { ReplyRow } from "../../aggregate.ts";
import { effective, type Override, type StoredClassification } from "../../answers.ts";
import type { Quorum } from "../../config.ts";
import { REPLY_PROMPTS } from "../../prompt.ts";
import type { Db, Tx } from "../client.ts";
import { cardChanges, feedback, classifications, optouts, overrides, posts, tableVersions, userCards } from "../schema.ts";
import { listedRank } from "./classifications.ts";
import { postWinners } from "./observations.ts";

/**
 * Quorum-reached replies dated from `sinceSec` on, each with what aggregation reads of it (answers.ts `effective`): its
 * override, over each listed classifier's newest classification, preferring glossary `glossaryVer`, then `REPLY_PROMPTS` in order.
 */
export async function replyRows(db: Db, quorum: Quorum, sinceSec: number, glossaryVer: string): Promise<ReplyRow[]> {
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
  const rows = await db
    .select({ pid: v.pid, contentHash: v.contentHash, tid: v.tid, uid: v.uid, postdate: v.postdate, textHash: v.textHash, hasImage: v.hasImage })
    .from(v)
    .where(gte(v.postdate, new Date(sinceSec * 1000)));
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
    .where(and(isNotNull(listedRank(classifications.classifier)), gte(v.postdate, new Date(sinceSec * 1000))))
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
    .where(gte(v.postdate, new Date(sinceSec * 1000)));
  const overridden = new Map<string, Override>(os.map(({ pid, contentHash, ...o }) => [key(pid, contentHash), o]));
  return rows.map(({ postdate, contentHash, ...r }) => ({
    ...r,
    postdate: postdate.getTime() / 1000,
    classification: effective(classified.get(key(r.pid, contentHash)) ?? [], overridden.get(key(r.pid, contentHash)) ?? null, REPLY_PROMPTS),
  }));
}

/** `${uid}\u0000${label}` pairs that at least `installs` installs reported. */
export async function disputedLabels(db: Db, installs: number): Promise<Set<string>> {
  const rows = await db
    .select({ uid: feedback.uid, label: feedback.label })
    .from(feedback)
    .groupBy(feedback.uid, feedback.label)
    .having(gte(count(), installs));
  return new Set(rows.map((r) => `${r.uid}\u0000${r.label}`));
}

export async function optedOutUids(db: Db, nowSec: number): Promise<Set<number>> {
  const rows = await db.select({ uid: optouts.uid }).from(optouts).where(gt(optouts.expiresAt, new Date(nowSec * 1000)));
  return new Set(rows.map((r) => r.uid));
}

export async function currentCards(db: Db): Promise<{ uid: number; card: UserCard }[]> {
  return db.select().from(userCards);
}

export interface Version {
  version: string;
  generatedAt: number; // unix seconds
  collect: boolean;
}

export async function latestVersion(db: Db | Tx): Promise<Version | null> {
  const [v] = await db.select().from(tableVersions).orderBy(desc(tableVersions.version)).limit(1);
  return v ? { ...v, generatedAt: v.generatedAt.getTime() / 1000 } : null;
}

const INSERT_CHUNK = 2000;

/**
 * Publishes `version` in one transaction: the version, its card changes (`card: null` removes a user), the current
 * cards, and the pruning of versions generated before `pruneBeforeSec`, whose changes go with them.
 */
export async function publish(db: Db, v: Version, changes: { uid: number; card: UserCard | null }[], pruneBeforeSec: number): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.insert(tableVersions).values({ ...v, generatedAt: new Date(v.generatedAt * 1000) });
    for (let i = 0; i < changes.length; i += INSERT_CHUNK) {
      const chunk = changes.slice(i, i + INSERT_CHUNK);
      await tx.insert(cardChanges).values(chunk.map((c) => ({ version: v.version, ...c })));
      const kept = chunk.flatMap((c) => (c.card ? [{ uid: c.uid, card: c.card }] : []));
      if (kept.length) await tx.insert(userCards).values(kept).onConflictDoUpdate({ target: userCards.uid, set: { card: sql`excluded.card` } });
      const removed = chunk.filter((c) => !c.card).map((c) => c.uid);
      if (removed.length) await tx.delete(userCards).where(inArray(userCards.uid, removed));
    }
    await tx.delete(tableVersions).where(and(lt(tableVersions.generatedAt, new Date(pruneBeforeSec * 1000)), ne(tableVersions.version, v.version)));
  });
}

/** The latest version and every current card, from one snapshot; null before the first generation. */
export async function fullTable(db: Db): Promise<{ v: Version; cards: { uid: number; card: UserCard }[] } | null> {
  return db.transaction(
    async (tx) => {
      const v = await latestVersion(tx);
      return v && { v, cards: await tx.select().from(userCards).orderBy(asc(userCards.uid)) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

/**
 * The latest version and each user's latest change since `since`, from one snapshot, so a generation that prunes in
 * between cannot shorten it; null when `since` is unknown or already pruned, or nothing is published.
 */
export async function changesSince(db: Db, since: string): Promise<{ v: Version; changes: { uid: number; card: UserCard | null }[] } | null> {
  return db.transaction(
    async (tx) => {
      const v = await latestVersion(tx);
      const [base] = await tx.select({ version: tableVersions.version }).from(tableVersions).where(eq(tableVersions.version, since));
      if (!v || !base) return null;
      const changes = await tx
        .selectDistinctOn([cardChanges.uid], { uid: cardChanges.uid, card: cardChanges.card })
        .from(cardChanges)
        .where(and(gt(cardChanges.version, since), lte(cardChanges.version, v.version)))
        .orderBy(cardChanges.uid, desc(cardChanges.version));
      return { v, changes };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
