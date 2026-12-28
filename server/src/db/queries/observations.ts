import { and, arrayOverlaps, desc, gte, inArray, isNull, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { PgColumn, PgSelect } from "drizzle-orm/pg-core";
import { MAX_OBSERVERS, type Quorum } from "../../config.ts";
import type { Db, Tx } from "../client.ts";
import { hotReplies, optouts, posts, threadFields, userNames } from "../schema.ts";
import { dropWithdrawnItems, openingSources, optedOutAmong, quoteSources, UNKNOWN_OPENING, withFrozenItems, withholdUnverifiableItems } from "./installs.ts";

type Observed = { observers: PgColumn; lastSeen: PgColumn };

const observerCount = (t: Observed) => sql<number>`cardinality(${t.observers})`;

/** The quorum test on a table's `observers`. */
export function reached(t: Observed, quorum: Quorum): SQL {
  return or(gte(observerCount(t), quorum.n), quorum.trusted.length ? arrayOverlaps(t.observers, quorum.trusted) : undefined)!;
}

/** Order that puts a thing's winning version first: the most observers, then the most recently seen. */
export function mostObserved(t: Observed): SQL[] {
  return [desc(observerCount(t)), desc(t.lastSeen)];
}

/**
 * Order that puts a thread's title first: a version that reached quorum, then one whose text is still kept, then as
 * mostObserved. Title classifications, hot replies and thread contexts must all take the same version, or hot replies
 * wait on a title nobody can classify.
 */
export function titleFirst(quorum: Quorum): SQL[] {
  return [sql`${reached(threadFields, quorum)} desc`, sql`${threadFields.value} is not null desc`, ...mostObserved(threadFields)];
}

/**
 * Each pid's winning version among those that reached quorum, for `q` = `selectDistinctOn([posts.pid], fields)` from
 * posts, made `$dynamic()`. `pids` narrows the pids, never the versions a winner is picked from; a filter on the
 * versions themselves would let a less observed version win.
 */
export function postWinners<Q extends PgSelect>(q: Q, quorum: Quorum, pids?: SQLWrapper): Q {
  return q.where(and(reached(posts, quorum), pids && inArray(posts.pid, pids))).orderBy(posts.pid, ...mostObserved(posts));
}

/**
 * Each hot reply's winning version, as postWinners for posts, for `q` = `selectDistinctOn([hotReplies.tid,
 * hotReplies.pid], fields)`; `pairs` narrows the (tid, pid) pairs.
 */
export function hotWinners<Q extends PgSelect>(q: Q, quorum: Quorum, pairs?: SQL): Q {
  return q.where(and(reached(hotReplies, quorum), pairs)).orderBy(hotReplies.tid, hotReplies.pid, ...mostObserved(hotReplies));
}

export function verifyNames(db: Db | Tx, quorum: Quorum, uids?: number[]) {
  return db
    .update(userNames)
    .set({ verifiedAt: sql`clock_timestamp()` })
    .where(and(isNull(userNames.verifiedAt), uids && inArray(userNames.uid, uids), reached(userNames, quorum)));
}

type Rows<T extends { $inferInsert: unknown }> = Omit<T["$inferInsert"], "observers" | "firstSeen" | "lastSeen">[];

export interface Observations {
  fields: Rows<typeof threadFields>;
  hot: Rows<typeof hotReplies>;
  posts: Rows<typeof posts>;
  names: Rows<typeof userNames>;
  unretained: { tid: number; uid: number }[];
}

function byKey<T>(rows: T[], key: (r: T) => string): T[] {
  return [...new Map(rows.map((r) => [key(r), r])).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r);
}

/**
 * Keep names separate and lock rows in key order to avoid deadlocks between uploads of the same page.
 * A quote and all its possible author links must become visible together. Their writes share the
 * frozen-item lock. Each accepted thread has at least a subject field.
 */
export async function addObservations(db: Db, install: string, o: Observations, quorum: Quorum): Promise<void> {
  const observer = (t: Observed) => sql`case when ${install}::text = any(${t.observers}) or ${observerCount(t)} >= ${MAX_OBSERVERS}
    then ${t.observers} else ${t.observers} || ${install}::text end`;
  const seen = { observers: [install] };
  const fields = byKey(o.fields, (r) => JSON.stringify([r.tid, r.field, r.contentHash]));
  const hot = byKey(o.hot, (r) => JSON.stringify([r.tid, r.pid, r.contentHash]));
  const replies = byKey(o.posts, (r) => JSON.stringify([r.pid, r.contentHash]));
  const names = byKey(o.names, (r) => JSON.stringify([r.uid, r.name]));
  await Promise.all([
    names.length &&
      db.transaction(async (tx) => {
        // Keep an opt-out from committing between the check and the upsert.
        await tx.execute(sql`lock table ${optouts} in share mode`);
        const hidden = await optedOutAmong(tx, names.map((r) => r.uid));
        const visible = names.filter((r) => !hidden.has(r.uid));
        if (!visible.length) return;
        await tx
          .insert(userNames)
          .values(visible.map((r) => ({ ...r, ...seen })))
          .onConflictDoUpdate({
            target: [userNames.uid, userNames.name],
            set: {
              observers: sql`(array_prepend(${install}::text, array_remove(${userNames.observers}, ${install})))[1:${MAX_OBSERVERS}]`,
              observedAt: sql`(array[clock_timestamp()] || array(
                select seen from unnest(${userNames.observers}, ${userNames.observedAt}) as s(id, seen) where id <> ${install}
              ))[1:${MAX_OBSERVERS}]`,
              lastSeen: sql`clock_timestamp()`,
            },
          });
        await verifyNames(tx, quorum, visible.map((r) => r.uid));
      }),
    fields.length && withFrozenItems(db, async tx => {
      const openingAuthors = fields.flatMap(r => r.uid == null ? [] : [r.uid]);
      // Opening versions have no first_seen. Reconcile old evidence before adding a link
      // that did not exist during an expired withdrawal.
      const expired = and(inArray(optouts.uid, openingAuthors), sql`${optouts.expiresAt} <= now()`);
      if (openingAuthors.length && (await tx.select({ uid: optouts.uid }).from(optouts).where(expired).limit(1)).length) {
        await dropWithdrawnItems(tx);
        await tx.delete(optouts).where(expired);
      }
      if (hot.length) {
        await tx
          .insert(hotReplies)
          .values(hot.map((r) => ({ ...r, ...seen })))
          .onConflictDoUpdate({ target: [hotReplies.tid, hotReplies.pid, hotReplies.contentHash], set: { observers: observer(hotReplies), lastSeen: sql`now()` } });
      }
      if (replies.length) {
        await tx
          .insert(posts)
          .values(replies.map((r) => ({ ...r, ...seen })))
          .onConflictDoUpdate({
            target: [posts.pid, posts.contentHash],
            // Rows stored before floor numbers, quoted pids and quoted uids were kept get them when read again; all three are in the hash.
            set: { observers: observer(posts), lastSeen: sql`now()`, lou: sql`coalesce(${posts.lou}, excluded.lou)`, quotedPid: sql`coalesce(${posts.quotedPid}, excluded.quoted_pid)`, quotedUid: sql`coalesce(${posts.quotedUid}, excluded.quoted_uid)` },
          });
      }
      await tx
        .insert(threadFields)
        .values(fields.map((r) => ({ ...r, ...seen })))
        .onConflictDoUpdate({
          target: [threadFields.tid, threadFields.field, threadFields.contentHash],
          // The text, and the opening post's author with it, come back when the thread is read again after a purge.
          set: { observers: observer(threadFields), lastSeen: sql`now()`, value: sql`coalesce(${threadFields.value}, excluded.value)`, uid: sql`coalesce(${threadFields.uid}, excluded.uid)` },
        });
      const unknown = o.unretained.length && await tx.execute(sql`
        insert into ${threadFields} (tid, field, content_hash, observers)
        select distinct a.tid, 'op_excerpt', ${UNKNOWN_OPENING}, '{}'::text[]
        from jsonb_to_recordset(${JSON.stringify(o.unretained)}::jsonb) a(tid bigint, uid bigint)
        where not exists (select 1 from (${openingSources(sql`a.tid`)}) f where f.uid = a.uid)
        on conflict (tid, field, content_hash) do update set last_seen = now() returning tid`);
      if (unknown && unknown.length) {
        // Only this upload can match an unretained UID to a withdrawal.
        const hidden = await optedOutAmong(tx, o.unretained.map(r => r.uid));
        await dropWithdrawnItems(tx, o.unretained.filter(r => hidden.has(r.uid)).map(r => r.tid));
        await withholdUnverifiableItems(tx);
        return;
      }
      const authors = [...openingAuthors, ...hot.map(r => r.uid), ...replies.flatMap(r => r.quotedUid == null ? [r.uid] : [r.uid, r.quotedUid])];
      if (!authors.length) return;
      // A new source can identify an old quote, or a re-read can restore a missing link to a known source.
      // PID zero is linked by the sample's thread even before the quoting PID is restored.
      const sources = replies.flatMap(r => r.quotedPid ? [r.quotedPid] : []);
      const linked = sources.length ? sql`select uid from (${quoteSources()}) src where ${inArray(sql`src.pid`, sources)}` : null;
      const [match] = await tx.select({ uid: optouts.uid }).from(optouts).where(and(
        sql`${optouts.expiresAt} > now()`,
        or(inArray(optouts.uid, authors), linked ? sql`${optouts.uid} in (${linked})` : undefined),
      )).limit(1);
      if (match) await dropWithdrawnItems(tx);
    }),
  ]);
}

const PID_CHUNK = 10_000;

export async function confirmedPids(db: Db, pids: number[], quorum: Quorum): Promise<Set<number>> {
  const unique = [...new Set(pids)];
  const held = new Set<number>();
  for (let i = 0; i < unique.length; i += PID_CHUNK) {
    const rows = await db
      .selectDistinct({ pid: posts.pid })
      .from(posts)
      .where(and(reached(posts, quorum), inArray(posts.pid, unique.slice(i, i + PID_CHUNK))));
    for (const r of rows) held.add(r.pid);
  }
  return held;
}
