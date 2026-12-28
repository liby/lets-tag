import type { FeedbackRequest } from "@lets-tag/shared";
import { and, eq, exists, gt, inArray, isNotNull, not, notExists, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { sliceContext } from "../../slice.ts";
import type { Db, Tx } from "../client.ts";
import { feedback, hotReplies, optouts, overrides, posts, threadFields, usedChallenges } from "../schema.ts";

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

/** Order freezes, withdrawals, new attributions and the purge before any of them reads the others' changes. */
export function withFrozenItems<T>(db: Db, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('overrides.item'))`);
    return fn(tx);
  });
}

/**
 * Hides `uid` until `untilSec`; an earlier self-removal that lasts longer is kept. Labeled slices that show any of
 * their floors are dropped, since those outlive the text purge; the person's reading of each reply stays.
 */
export async function optOut(db: Db, uid: number, untilSec: number): Promise<void> {
  await withFrozenItems(db, async (tx) => {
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

export function optedOut(db: Db | Tx, uid: SQLWrapper): SQL {
  return exists(db.select({ uid: optouts.uid }).from(optouts).where(and(eq(optouts.uid, uid), gt(optouts.expiresAt, sql`now()`))));
}

/** Whether any of the uid array `uids` is opted out now. */
export function anyOptedOut(db: Db | Tx, uids: SQLWrapper): SQL {
  return exists(db.select({ uid: optouts.uid }).from(optouts).where(and(sql`${optouts.uid} = any(${uids})`, gt(optouts.expiresAt, sql`now()`))));
}

/** A positive reply PID identifies the same source across floors, hot boxes and quotes. PID 0 is thread-local. */
export function quoteSources() {
  return sql`select pid, uid, first_seen from ${posts} where pid > 0
    union all select pid, uid, first_seen from ${hotReplies} where pid > 0
    union all select quoted_pid, quoted_uid, first_seen from ${posts} where quoted_pid > 0 and quoted_uid is not null`;
}

// These links survive the text purge. Zero identifies only this thread's opening post.
function openingLinks(tid: SQLWrapper) {
  return sql`select quoted_uid as uid, first_seen from ${posts} where tid = ${tid} and quoted_pid = 0 and quoted_uid is not null
    union all select uid, first_seen from ${posts} where tid = ${tid} and pid = 0
    union all select uid, first_seen from ${hotReplies} where tid = ${tid} and pid = 0`;
}

// Unlike posts, opening versions have no first_seen. New links are reconciled on ingest.
export function openingSources(tid: SQLWrapper) {
  return sql`select uid, '-infinity'::timestamptz as first_seen from ${threadFields}
      where tid = ${tid} and field = 'op_excerpt' and uid is not null
    union all ${openingLinks(tid)}`;
}

// An opening author reported without text has no version to keep a UID on. Mark the uncertainty
// without an author or observer ID so a stale slice cannot be frozen again.
export const UNKNOWN_OPENING = "unknown-opening-author";
function unknownOpening(tid: SQLWrapper) {
  return sql`exists (select 1 from ${threadFields} where tid = ${tid} and field = 'op_excerpt' and content_hash = ${UNKNOWN_OPENING})`;
}

// A live excerpt or quote can outlast a conflicting author report. Do not infer
// consent from a missing UID. A frozen sample already retains its original authors.
export function forgottenOpening(tid: SQLWrapper) {
  return sql`exists (select 1 from ${threadFields} where tid = ${tid} and field = 'op_excerpt' and value is null)`;
}

/** A PID-zero body is opening text, even if no excerpt or quote accompanies it. */
export function visibleBody(db: Db | Tx, pid: SQLWrapper, tid: SQLWrapper) {
  const authors = sql`array(select uid from (${openingSources(tid)}) opening)`;
  return or(sql`${pid} <> 0`, and(not(forgottenOpening(tid)), not(anyOptedOut(db, authors))));
}

// A withdrawal can still be on file when upgrading, even after expiry. Check for overlap with the
// stored sample and source before discarding that evidence. Live slices use only current withdrawals.
function contextWithdrawal(tid: SQL, quotes: SQL, legacy?: SQL) {
  const since = legacy ? sql`${overrides.updatedAt}` : sql`now()`;
  return sql`exists (
    with quoted as (
      select p.quoted_pid, p.quoted_uid, p.first_seen from (${quotes}) q
        join ${posts} p on p.pid = q.pid and p.uid = q.uid and (p.content_hash = q.hash or (q.hash is null and ${legacy ?? sql`true`}))
    )
    select 1 from ${optouts} o join (
    select uid, greatest(${since}, first_seen) as since from (${openingSources(tid)}) sources
    union all select quoted_uid, greatest(${since}, first_seen) from quoted
    union all
    select src.uid, greatest(${since}, q.first_seen, src.first_seen) from quoted q
      join (${quoteSources()}) src on src.pid = q.quoted_pid where q.quoted_pid > 0
  ) a on a.uid = o.uid where o.expires_at > a.since)`;
}

// Preserve the database's full timestamp precision when a sample is replaced during evaluation.
export const sampleRevision = sql<string>`extract(epoch from ${overrides.updatedAt})::text`;

/** A frozen input must still be the same retained sample, even after the opt-out itself expires. */
export async function withdrawnContexts(db: Db | Tx, contexts: ReturnType<typeof sliceContext>[]) {
  if (contexts.every(c => !c.frozen && c.tid === null && !c.quotes.length)) return [];
  const frozen = db.select({ pid: overrides.pid }).from(overrides).where(and(
    eq(overrides.pid, sql`(c.item->'frozen'->>'pid')::bigint`),
    eq(overrides.contentHash, sql`c.item->'frozen'->>'hash'`),
    eq(sampleRevision, sql`c.item->'frozen'->>'revision'`),
    availableItem(db),
  ));
  const quotes = sql`select * from jsonb_to_recordset(c.item->'quotes') as f(pid bigint, uid bigint, hash text)`;
  // A slice without a visible opening excerpt can still contain a quote of that opening.
  const tid = sql`coalesce((c.item->>'tid')::bigint, opening.tid)`;
  const check = sql`select ${forgottenOpening(tid)} or ${contextWithdrawal(tid, quotes)} or opening.purged from (
    select min(p.tid) as tid, bool_or(p.quoted_text is null) as purged
      from (${quotes}) q join ${posts} p on p.pid = q.pid and p.uid = q.uid
      where (q.hash is null or q.hash = p.content_hash) and p.quoted_pid = 0
  ) opening`;
  const rows = await db
    .select({ index: sql<number>`(c.n - 1)::int` })
    .from(sql`jsonb_array_elements(${JSON.stringify(contexts)}::jsonb) with ordinality as c(item, n)`)
    .where(sql`case when c.item ? 'frozen' then ${notExists(frozen)} else (${check}) end`);
  return rows.map(r => r.index);
}

const itemTid = sql`(${overrides.item}->>'tid')::bigint`;
const openingUnverified = sql`${overrides.item} ? 'openingUnverified'`;

export function availableItem(db: Db | Tx) {
  return and(isNotNull(overrides.item), not(openingUnverified), not(withdrawnItem(db)));
}

function withdrawnItem(db: Db | Tx) {
  const item = overrides.item;
  const quotes = sql`select (f->>'pid')::bigint as pid, (f->>'uid')::bigint as uid,
      coalesce(f->'target'->>'contentHash', f->>'quotingHash') as hash, f->'quote'->>'text' as original,
      f->>'text' as body, array(select jsonb_array_elements_text(f->'images')) as pictures
    from jsonb_array_elements(${item}->'floors') f where f->>'quote' is not null`;
  // Before quotingHash, the frozen body and its pictures still identify the text_hash from observe.ts.
  const legacy = sql`p.tid = ${itemTid} and p.first_seen <= ${overrides.updatedAt} and (p.quoted_text is null or p.quoted_text = q.original)
    and p.text_hash = encode(sha256(convert_to(case when '' <> any(q.pictures)
      then '[' || to_json(q.body)::text || ',' || array_to_json(q.pictures)::text || ']' else q.body end, 'UTF8')), 'hex')`;
  const original = exists(db.select({ uid: optouts.uid }).from(optouts).where(and(
    sql`${optouts.uid} = any(${overrides.itemUids})`, gt(optouts.expiresAt, overrides.updatedAt),
  )));
  return or(original, contextWithdrawal(itemTid, quotes, legacy))!;
}

export function dropWithdrawnItems(tx: Tx, withdrawnOpenings: number[] = []) {
  return tx.update(overrides).set({ item: null, itemUids: null }).where(and(
    isNotNull(overrides.item), or(inArray(itemTid, withdrawnOpenings), withdrawnItem(tx)),
  ));
}

// Mark the sample itself so a fresh observation cannot silently re-enable it. Keep the
// original authors for withdrawals, without retaining the expiring UID or a digest of it.
export function withholdUnverifiableItems(tx: Tx, cutoff?: Date) {
  const losingAuthor = cutoff && exists(tx.select({ uid: threadFields.uid }).from(threadFields).where(and(
    eq(threadFields.tid, itemTid),
    eq(threadFields.field, "op_excerpt"),
    sql`${threadFields.uid} <> all(${overrides.itemUids})`,
    sql`not exists (select 1 from (${openingLinks(itemTid)}) l where l.uid = ${threadFields.uid})`,
  )).groupBy(threadFields.uid).having(sql`max(${threadFields.lastSeen}) < ${cutoff.toISOString()}::timestamptz`));
  return tx.update(overrides)
    .set({ item: sql`${overrides.item} || '{"openingUnverified":true}'::jsonb` })
    .where(and(isNotNull(overrides.item), not(openingUnverified), or(unknownOpening(itemTid), losingAuthor)));
}
