import type { FeedbackRequest } from "@lets-tag/shared";
import { and, eq, exists, gt, inArray, isNotNull, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { sliceContext } from "../../slice.ts";
import type { Db, Tx } from "../client.ts";
import { feedback, optouts, overrides, posts, threadFields, usedChallenges } from "../schema.ts";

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
  const label = req.label.replace(/ ([粉黑])$/, "$1");
  await db
    .insert(feedback)
    .values({ uid: req.uid, label, install, reason: req.reason })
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
    await dropWithdrawnItems(tx);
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
export function anyOptedOut(db: Db | Tx, uids: SQLWrapper): SQL {
  return exists(db.select({ uid: optouts.uid }).from(optouts).where(and(sql`${optouts.uid} = any(${uids})`, gt(optouts.expiresAt, sql`now()`))));
}

// As in threadContexts and threadFloors, even a losing observation can identify the author.
// For legacy context floors without version hashes check every possible source of the quote.
function hiddenContext(db: Db | Tx, tid: SQL, quotes: SQL, legacy = sql`true`) {
  return anyOptedOut(db, sql`array(
    select uid from ${threadFields} where tid = ${tid} and field = 'op_excerpt'
    union all
    select src.uid from (${quotes}) q
      join ${posts} p on p.pid = q.pid and p.uid = q.uid and (p.content_hash = q.hash or (q.hash is null and ${legacy}))
      join ${posts} src on src.pid = p.quoted_pid
  )`);
}

/** Positions of slices with a withdrawn author named after the slice was built. */
export async function withdrawnContexts(db: Db | Tx, contexts: ReturnType<typeof sliceContext>[]) {
  if (!contexts.length) return [];
  const rows = await db
    .select({ index: sql<number>`(c.n - 1)::int` })
    .from(sql`jsonb_array_elements(${JSON.stringify(contexts)}::jsonb) with ordinality as c(item, n)`)
    .where(hiddenContext(db, sql`(c.item->>'tid')::bigint`, sql`select * from jsonb_to_recordset(c.item->'quotes') as f(pid bigint, uid bigint, hash text)`));
  return rows.map(r => r.index);
}

export function withdrawnItem(db: Db | Tx) {
  const item = overrides.item;
  const tid = sql`(${item}->>'tid')::bigint`;
  const quotes = sql`select (f->>'pid')::bigint as pid, (f->>'uid')::bigint as uid,
      coalesce(f->'target'->>'contentHash', f->>'quotingHash') as hash, f->'quote'->>'text' as original
    from jsonb_array_elements(${item}->'floors') f where f->>'quote' is not null`;
  const legacy = sql`p.tid = ${tid} and p.first_seen <= ${overrides.updatedAt} and (p.quoted_text is null or p.quoted_text = q.original)`;
  return or(anyOptedOut(db, overrides.itemUids), hiddenContext(db, tid, quotes, legacy))!;
}

export function dropWithdrawnItems(db: Db | Tx) {
  return db.update(overrides).set({ item: null, itemUids: null }).where(and(isNotNull(overrides.item), withdrawnItem(db)));
}
