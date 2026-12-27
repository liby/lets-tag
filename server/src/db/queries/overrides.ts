import { and, count, desc, eq, exists, isNotNull, ne, not, notInArray, or, sql } from "drizzle-orm";
import type { Quorum } from "../../config.ts";
import { sliceContext } from "../../slice.ts";
import type { Db, Tx } from "../client.ts";
import { feedback, classifications, overrides, posts, userCards } from "../schema.ts";
import { dropWithdrawnItems, optedOut, optedOutAmong, sampleRevision, withdrawnContexts, withdrawnItem } from "./installs.ts";
import { postWinners } from "./observations.ts";

/** Labeled slices kept past the text purge. Higher = a larger labeled set, and more text kept longer. */
export const MAX_ITEMS = 1000;

export type OverrideRow = typeof overrides.$inferInsert;

/** The winning version of `pid`, null when none reached quorum. */
export async function winnerOf(db: Db | Tx, quorum: Quorum, pid: number): Promise<{ pid: number; contentHash: string; tid: number; uid: number } | null> {
  const [w] = await postWinners(
    db.selectDistinctOn([posts.pid], { pid: posts.pid, contentHash: posts.contentHash, tid: posts.tid, uid: posts.uid }).from(posts).$dynamic(),
    quorum,
    db.select({ pid: posts.pid }).from(posts).where(eq(posts.pid, pid)),
  );
  return w ?? null;
}

/** The author of stored reply version (`pid`, `contentHash`), or null when no reader reported that version. */
export async function versionAuthor(db: Tx, pid: number, contentHash: string): Promise<number | null> {
  const [row] = await db.select({ uid: posts.uid }).from(posts).where(and(eq(posts.pid, pid), eq(posts.contentHash, contentHash))).limit(1);
  return row?.uid ?? null;
}

/**
 * Every stored version of `pid` with every classification and override of it: what the operator looks at to correct it.
 */
export async function replyDetail(db: Db, pid: number) {
  const [versions, js, os] = await Promise.all([
    db
      .select({
        contentHash: posts.contentHash,
        tid: posts.tid,
        uid: posts.uid,
        lou: posts.lou,
        postdate: posts.postdate,
        ownText: posts.ownText,
        quotedText: posts.quotedText,
        observers: sql<number>`cardinality(${posts.observers})`,
      })
      .from(posts)
      .where(eq(posts.pid, pid)),
    db
      .select({
        contentHash: classifications.contentHash,
        classifier: classifications.classifier,
        promptVer: classifications.promptVer,
        glossaryVer: classifications.glossaryVer,
        model: classifications.model,
        candidates: classifications.candidates,
        answers: classifications.answers,
        imagesSeen: classifications.imagesSeen,
        why: classifications.why,
        createdAt: classifications.createdAt,
      })
      .from(classifications)
      .where(eq(classifications.pid, pid))
      .orderBy(desc(classifications.createdAt)),
    db
      .select({
        contentHash: overrides.contentHash,
        stances: overrides.stances,
        purpose: overrides.purpose,
        sarcasm: overrides.sarcasm,
        source: overrides.source,
        by: overrides.by,
        note: overrides.note,
        updatedAt: overrides.updatedAt,
      })
      .from(overrides)
      .where(eq(overrides.pid, pid)),
  ]);
  return { pid, versions, classifications: js, overrides: os };
}

/**
 * Replaces the reading of one reply version; a classifier never writes here. `row.item` is frozen only while the
 * labeled set has room and no one in it has opted out; returns whether it was.
 */
export async function saveOverride(tx: Tx, row: OverrideRow): Promise<boolean> {
  let freeze = false;
  if (row.item) {
    const others = and(isNotNull(overrides.item), or(ne(overrides.pid, row.pid), ne(overrides.contentHash, row.contentHash)));
    const [held] = await tx.select({ n: count() }).from(overrides).where(others);
    freeze = held!.n < MAX_ITEMS && (await optedOutAmong(tx, row.itemUids ?? [])).size === 0 && (await withdrawnContexts(tx, [sliceContext(row.item)])).length === 0;
  }
  // Reconcile any legacy sample before a correction advances its timestamp without replacing its text.
  if (!freeze) await dropWithdrawnItems(tx);
  await saveRow(tx, freeze ? row : { ...row, item: null, itemUids: null });
  return freeze;
}

async function saveRow(tx: Tx, row: OverrideRow): Promise<void> {
  await tx
    .insert(overrides)
    .values(row)
    .onConflictDoUpdate({
      target: [overrides.pid, overrides.contentHash],
      set: {
        uid: row.uid,
        stances: row.stances,
        purpose: row.purpose ?? null,
        sarcasm: row.sarcasm ?? null,
        source: row.source,
        by: row.by,
        note: row.note ?? null,
        // A later correction without a slice keeps the one frozen earlier.
        item: sql`coalesce(excluded.item, ${overrides.item})`,
        itemUids: sql`coalesce(excluded.item_uids, ${overrides.itemUids})`,
        updatedAt: sql`now()`,
      },
    });
}

export async function deleteOverride(db: Db, pid: number, contentHash: string): Promise<boolean> {
  const rows = await db.delete(overrides).where(and(eq(overrides.pid, pid), eq(overrides.contentHash, contentHash))).returning({ pid: overrides.pid });
  return rows.length > 0;
}

/**
 * Up to `n` random replies whose text is kept, by authors who have not opted out, with no override yet and not in
 * `exclude`: draws for the labeled set. `classifiedBy` keeps those a given classifier already classified under glossary
 * `glossaryVer`, which is what `eval` can compare with a slice drawn now, so its answers are compared at no cost.
 */
export async function drawReplies(db: Db, quorum: Quorum, n: number, classifiedBy: string | null, glossaryVer: string, exclude: number[]) {
  const p = postWinners(
    db
      .selectDistinctOn([posts.pid], { pid: posts.pid, contentHash: posts.contentHash, tid: posts.tid, uid: posts.uid, ownText: posts.ownText, imageOnly: posts.imageOnly })
      .from(posts)
      .$dynamic(),
    quorum,
    db.select({ pid: posts.pid }).from(posts).where(isNotNull(posts.ownText)),
  ).as("p");
  const labeled = db.select().from(overrides).where(and(eq(overrides.pid, p.pid), eq(overrides.contentHash, p.contentHash)));
  const classified = classifiedBy
    ? exists(db.select().from(classifications).where(and(eq(classifications.pid, p.pid), eq(classifications.contentHash, p.contentHash), eq(classifications.classifier, classifiedBy), eq(classifications.glossaryVer, glossaryVer))))
    : undefined;
  return db
    .select({ pid: p.pid, contentHash: p.contentHash, tid: p.tid, uid: p.uid })
    .from(p)
    .where(and(isNotNull(p.ownText), not(p.imageOnly), not(exists(labeled)), not(optedOut(db, p.uid)), classified, exclude.length ? notInArray(p.pid, exclude) : undefined))
    .orderBy(sql`random()`)
    .limit(n);
}

/**
 * The labeled set: every override with a frozen slice, and every classification of those reply versions. A slice
 * showing someone opted out is left out even before the purge drops it, as a correction saved while they opted out can
 * hold one.
 */
export async function labeledSet(db: Db) {
  const kept = and(isNotNull(overrides.item), not(withdrawnItem(db)));
  const items = await db
    .select({
      pid: overrides.pid,
      contentHash: overrides.contentHash,
      stances: overrides.stances,
      purpose: overrides.purpose,
      sarcasm: overrides.sarcasm,
      source: overrides.source,
      item: overrides.item,
      revision: sampleRevision,
    })
    .from(overrides)
    .where(kept);
  const js = await db
    .select({
      pid: classifications.pid,
      contentHash: classifications.contentHash,
      termsHash: classifications.termsHash,
      classifier: classifications.classifier,
      promptVer: classifications.promptVer,
      candidates: classifications.candidates,
      answers: classifications.answers,
      imagesSeen: classifications.imagesSeen,
    })
    .from(classifications)
    .innerJoin(overrides, and(eq(overrides.pid, classifications.pid), eq(overrides.contentHash, classifications.contentHash), kept));
  return {
    items: items.map(({ item, revision, ...row }) => ({
      ...row, item: { ...item!, frozen: { pid: row.pid, hash: row.contentHash, revision } },
    })),
    classifications: js,
  };
}

export function visibleCards(db: Db, uid?: number) {
  return db.select().from(userCards).where(and(not(optedOut(db, userCards.uid)), uid === undefined ? undefined : eq(userCards.uid, uid)));
}

/** A user's published card and the reports on it. */
export async function userDetail(db: Db, uid: number) {
  const [card] = await visibleCards(db, uid);
  const reports = await db
    .select({ label: feedback.label, reason: feedback.reason, updatedAt: feedback.updatedAt })
    .from(feedback)
    .where(eq(feedback.uid, uid))
    .orderBy(desc(feedback.updatedAt));
  return { uid, card: card?.card ?? null, reports };
}

/** Labels reported by at least `installs` installs, most reported first. */
export async function reportedLabels(db: Db, installs: number) {
  return db
    .select({ uid: feedback.uid, label: feedback.label, reports: count() })
    .from(feedback)
    .groupBy(feedback.uid, feedback.label)
    .having(sql`count(*) >= ${installs}`)
    .orderBy(desc(count()));
}
