import type { FeedbackRequest } from "@lets-tag/shared";
import { and, eq, exists, gt, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Db, Tx } from "../client.ts";
import { feedback, optouts, overrides, usedChallenges, userNames } from "../schema.ts";

/** Records a redeemed challenge; false if it was redeemed before. */
export async function redeemChallenge(db: Db, challenge: string, expiresAtSec: number): Promise<boolean> {
  const fresh = await db
    .insert(usedChallenges)
    .values({ challenge, expiresAt: new Date(expiresAtSec * 1000) })
    .onConflictDoNothing()
    .returning({ challenge: usedChallenges.challenge });
  return fresh.length > 0;
}

/** One report per install, uid and label; a new one replaces the install's earlier reason. */
export async function saveFeedback(db: Db, install: string, req: FeedbackRequest): Promise<void> {
  await db
    .insert(feedback)
    .values({ uid: req.uid, label: req.label, install, reason: req.reason })
    .onConflictDoUpdate({ target: [feedback.uid, feedback.label, feedback.install], set: { reason: req.reason, updatedAt: sql`now()` } });
}

/**
 * Orders an opt-out against freezing a labeled slice: either the opt-out clears a slice frozen before it, or the freeze
 * sees the opt-out and keeps no slice.
 */
export async function lockFrozenItems(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('overrides.item'))`);
}

/**
 * Hides `uid` until `untilSec`; an earlier self-removal that lasts longer is kept. Labeled slices that show any of
 * their floors are dropped, since those outlive the text purge; the person's reading of each reply stays.
 */
export async function optOut(db: Db, uid: number, untilSec: number): Promise<void> {
  await db.transaction(async (tx) => {
    await lockFrozenItems(tx);
    await tx
      .insert(optouts)
      .values({ uid, expiresAt: new Date(untilSec * 1000) })
      .onConflictDoUpdate({ target: optouts.uid, set: { expiresAt: sql`greatest(${optouts.expiresAt}, excluded.expires_at)` } });
    await tx.delete(userNames).where(eq(userNames.uid, uid));
    await tx.update(overrides).set({ item: null, itemUids: null }).where(sql`${uid} = any(${overrides.itemUids})`);
  });
}

/** Those of `uids` opted out now, checked right before a request about their replies is sent or stored. */
export async function optedOutAmong(db: Db | Tx, uids: number[]): Promise<Set<number>> {
  if (!uids.length) return new Set();
  const rows = await db.select({ uid: optouts.uid }).from(optouts).where(and(inArray(optouts.uid, [...new Set(uids)]), gt(optouts.expiresAt, sql`now()`)));
  return new Set(rows.map((r) => r.uid));
}

export function optedOut(db: Db, uid: SQLWrapper): SQL {
  return exists(db.select({ uid: optouts.uid }).from(optouts).where(and(eq(optouts.uid, uid), gt(optouts.expiresAt, sql`now()`))));
}

/** Whether any of the uid array `uids` is opted out now. */
export function anyOptedOut(db: Db, uids: SQLWrapper): SQL {
  return exists(db.select({ uid: optouts.uid }).from(optouts).where(and(sql`${optouts.uid} = any(${uids})`, gt(optouts.expiresAt, sql`now()`))));
}
