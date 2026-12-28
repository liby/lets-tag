import { IMAGE_TEXT } from "@lets-tag/shared";
import { and, asc, desc, eq, exists, gt, gte, inArray, isNotNull, ne, not, or, sql, sum, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Quorum } from "../../config.ts";
import { YES, type HotAnswers, type ReplyAnswers } from "../../answers.ts";
import { CLASSIFIERS } from "../../classifiers.ts";
import type { Candidate } from "../../glossary.ts";
import type { Db, Tx } from "../client.ts";
import { hotClassifications, hotReplies, modelRequests, classifications, posts, skippedReplies, threadFields, titleClassifications, userCards } from "../schema.ts";
import { optedOut, visibleBody } from "./installs.ts";
import { hotWinners, postWinners, reached, titleFirst } from "./observations.ts";

/** Who asks, and under which versions; work is pending until a classification under the current ones exists. */
export interface Versions {
  classifier: string;
  promptVer: string;
  glossaryVer: string;
}

/** The rank of a stored classifier id in CLASSIFIERS, best = 0; null for an id not listed, which counts for nothing. */
export function listedRank(classifier: SQLWrapper): SQL {
  return sql`case ${sql.join(CLASSIFIERS.map((id, rank) => sql`when ${classifier} = ${id} then ${rank}::int`), sql` `)} end`;
}

/** Rows whose `columns` match none of `rows`; no condition when `rows` is empty. */
function noneOf(columns: SQLWrapper[], rows: (string | number)[][]): SQL | undefined {
  if (rows.length === 0) return undefined;
  const tuple = (xs: SQLWrapper[]) => sql`(${sql.join(xs, sql`, `)})`;
  return sql`${tuple(columns)} not in (${sql.join(rows.map((r) => tuple(r.map((x) => sql`${x}`))), sql`, `)})`;
}

/**
 * A hot reply is classified, and classified again under a new title, while readers still see it in NGA's hot reply box.
 */
const HOT_WINDOW = sql`now() - interval '7 days'`;

export interface PendingTitle {
  tid: number;
  contentHash: string;
  subject: string;
}

/**
 * Quorum-reached titles of threads with a quorum-reached hot reply readers still see, not classified by this classifier
 * under the current prompt. Only the hot reply card reads a title's classification.
 */
export async function pendingTitles(db: Db, quorum: Quorum, v: Versions, exclude: [number, string][], limit: number): Promise<PendingTitle[]> {
  const s = db
    .selectDistinctOn([threadFields.tid], {
      tid: threadFields.tid,
      contentHash: threadFields.contentHash,
      subject: threadFields.value,
    })
    .from(threadFields)
    // titleFirst ranks versions passing both filters first, so filtering here picks the same version over fewer rows.
    .where(and(eq(threadFields.field, "subject"), reached(threadFields, quorum), isNotNull(threadFields.value)))
    .orderBy(threadFields.tid, ...titleFirst(quorum))
    .as("s");
  const classified = db
    .select()
    .from(titleClassifications)
    .where(and(eq(titleClassifications.tid, s.tid), eq(titleClassifications.contentHash, s.contentHash), eq(titleClassifications.promptVer, v.promptVer), eq(titleClassifications.classifier, v.classifier)));
  const hot = db
    .select()
    .from(hotReplies)
    .where(and(eq(hotReplies.tid, s.tid), reached(hotReplies, quorum), not(hotReplies.imageOnly), gt(hotReplies.lastSeen, HOT_WINDOW)));
  const rows = await db
    .select()
    .from(s)
    .where(and(not(exists(classified)), exists(hot), noneOf([s.tid, s.contentHash], exclude)))
    .limit(limit);
  return rows.map((r) => ({ ...r, subject: r.subject! }));
}

export interface PendingHot {
  tid: number;
  pid: number;
  uid: number;
  contentHash: string;
  text: string;
}

/**
 * Hot replies with text, seen within the hot window, with no classification by this classifier under the current
 * versions and title; oldest first.
 */
export async function pendingHot(db: Db, quorum: Quorum, v: Versions, exclude: [number, number, string][], limit: number): Promise<PendingHot[]> {
  const recent = db.select({ tid: hotReplies.tid, pid: hotReplies.pid }).from(hotReplies).where(gt(hotReplies.lastSeen, HOT_WINDOW));
  const h = hotWinners(
    db
      .selectDistinctOn([hotReplies.tid, hotReplies.pid], {
        tid: hotReplies.tid,
        pid: hotReplies.pid,
        contentHash: hotReplies.contentHash,
        uid: hotReplies.uid,
        text: hotReplies.text,
        imageOnly: hotReplies.imageOnly,
        firstSeen: hotReplies.firstSeen,
        lastSeen: hotReplies.lastSeen,
      })
      .from(hotReplies)
      .$dynamic(),
    quorum,
    inArray(sql`(${hotReplies.tid}, ${hotReplies.pid})`, recent),
  ).as("h");
  const s = db
    .select({ contentHash: threadFields.contentHash })
    .from(threadFields)
    .where(and(eq(threadFields.tid, h.tid), eq(threadFields.field, "subject")))
    .orderBy(...titleFirst(quorum))
    .limit(1)
    .as("s");
  const classified = db
    .select()
    .from(hotClassifications)
    .where(
      and(
        eq(hotClassifications.tid, h.tid),
        eq(hotClassifications.pid, h.pid),
        eq(hotClassifications.contentHash, h.contentHash),
        eq(hotClassifications.subjectHash, s.contentHash),
        eq(hotClassifications.promptVer, v.promptVer),
        eq(hotClassifications.glossaryVer, v.glossaryVer),
        eq(hotClassifications.classifier, v.classifier),
      ),
    );
  const rows = await db
    .select({ tid: h.tid, pid: h.pid, uid: h.uid, contentHash: h.contentHash, text: h.text })
    .from(h)
    .innerJoinLateral(s, sql`true`)
    .where(
      and(
        isNotNull(h.text),
        ne(sql`btrim(${h.text})`, ""),
        not(h.imageOnly),
        gt(h.lastSeen, HOT_WINDOW),
        not(exists(classified)),
        not(optedOut(db, h.uid)),
        visibleBody(db, h.pid, h.tid),
        noneOf([h.tid, h.pid, h.contentHash], exclude),
      ),
    )
    .orderBy(asc(h.firstSeen))
    .limit(limit);
  return rows.map((r) => ({ ...r, text: r.text! }));
}

/**
 * Days of posting that make an author active; their replies are classified first. Longer = activity weighs older posts.
 */
const ACTIVE_DAYS = 3;
/**
 * Replies of one author per round of the queue, newest first; every author's round comes before anyone's next. As many
 * as a style tag needs, so the first round shows whether an author may get a label. Larger = fewer authors reached per
 * classified reply.
 */
const AUTHOR_ROUND = 8;
/** A classification under an older prompt is asked again when some candidate's raw support or oppose reaches this. */
const RECLASSIFY_MIN_STANCE = 0.5;

/**
 * `pending`: replies no classifier at or above this one has classified under the current glossary. `images`: replies
 * with pictures, every one with a known path, which no classifier at or above this one has classified having seen them
 * under the current glossary. `reclassify`: replies a listed classifier classified under an older prompt, taking a side,
 * that no classifier at or above this one has classified under the current prompt: so a cheaper classifier can bring
 * a better one's old readings to the questions the current prompt asks. The online worker reclassifies text only.
 */
export type Scope = "pending" | "images" | "reclassify" | "reclassifyText";

export interface PendingReply {
  pid: number;
  contentHash: string;
  tid: number;
  uid: number;
}

/**
 * Replies with text in `scope` for classifier `v.classifier`, ranked: those never classified first, so a new prompt or
 * glossary does not queue its reclassifications in front of new replies; then every author's first round of
 * AUTHOR_ROUND replies, counting those already classified, so a backlog reaches many people before it deepens any one;
 * then later rounds of the authors a further reply may still label (a reply at YES on some side, no label in the
 * last table), of those already labeled, and last of those who took no side in a round. Within a group, by round, then
 * by how many replies their author posted in the last ACTIVE_DAYS, so the people readers meet most are classified first;
 * then newest first. `atLeast` lists the classifiers ranked at or above `v.classifier`.
 */
export async function pendingReplies(
  db: Db,
  quorum: Quorum,
  v: Versions,
  atLeast: string[],
  scope: Scope,
  exclude: [number, string][],
  limit: number,
  authors?: number,
): Promise<PendingReply[]> {
  const p = postWinners(
    db
      .selectDistinctOn([posts.pid], {
        pid: posts.pid,
        contentHash: posts.contentHash,
        tid: posts.tid,
        uid: posts.uid,
        ownText: posts.ownText,
        quotedText: posts.quotedText,
        images: posts.images,
        quotedImages: posts.quotedImages,
        imageOnly: posts.imageOnly,
        postdate: posts.postdate,
      })
      .from(posts)
      .$dynamic(),
    quorum,
    // Served by the partial index on unpurged rows: only pids that still have text can be pending.
    db.select({ pid: posts.pid }).from(posts).where(isNotNull(posts.ownText)),
  ).as("p");
  const activity = db
    .select({ uid: posts.uid, n: sql<number>`count(distinct ${posts.pid})`.as("n") })
    .from(posts)
    .where(and(gt(posts.postdate, sql`now() - make_interval(days => ${ACTIVE_DAYS})`), not(posts.imageOnly), reached(posts, quorum)))
    .groupBy(posts.uid)
    .as("activity");
  // The `authors` most active authors not opted out: most replies in the last ACTIVE_DAYS, then most replies at all.
  // Ranked whether or not their replies are classified yet, so the same authors stay in it run after run.
  const mostActive = (n: number) =>
    db
      .select({ uid: posts.uid })
      .from(posts)
      .leftJoin(activity, eq(activity.uid, posts.uid))
      .where(and(not(posts.imageOnly), reached(posts, quorum), not(optedOut(db, posts.uid))))
      .groupBy(posts.uid, activity.n)
      .orderBy(desc(sql`coalesce(${activity.n}, 0)`), desc(sql`count(distinct ${posts.pid})`), asc(posts.uid))
      .limit(n);
  const done = db
    .select({
      uid: posts.uid,
      classified: sql<number>`count(distinct ${classifications.pid})`.as("classified"),
      sided: sql<number>`count(distinct ${classifications.pid}) filter (where ${classifications.stance} >= ${YES})`.as("sided"),
    })
    .from(classifications)
    .innerJoin(posts, eq(posts.pid, classifications.pid))
    .where(inArray(classifications.classifier, atLeast))
    .groupBy(posts.uid)
    .as("done");
  const round = sql`(coalesce(${done.classified}, 0) + row_number() over (partition by ${p.uid} order by ${p.postdate} desc) - 1) / ${AUTHOR_ROUND}`;
  const labeled = db
    .select({ uid: userCards.uid })
    .from(userCards)
    .where(and(eq(userCards.uid, p.uid), sql`json_array_length(${userCards.card} -> 'labels') > 0`));
  const group = sql`case when ${round} = 0 then 0 when ${exists(labeled)} then 2 when coalesce(${done.sided}, 0) > 0 then 1 else 3 end`;
  const skipped = db
    .select()
    .from(skippedReplies)
    .where(and(eq(skippedReplies.pid, p.pid), eq(skippedReplies.contentHash, p.contentHash), eq(skippedReplies.glossaryVer, v.glossaryVer)));
  const classification = (...conds: (SQL | undefined)[]) =>
    db
      .select()
      .from(classifications)
      .where(and(eq(classifications.pid, p.pid), eq(classifications.contentHash, p.contentHash), ...conds));
  const byAtLeast = inArray(classifications.classifier, atLeast);
  const picture = sql`'%' || ${IMAGE_TEXT} || '%'`;
  const placeholders = (text: SQLWrapper) => sql`(char_length(coalesce(${text}, '')) - char_length(replace(coalesce(${text}, ''), ${IMAGE_TEXT}, ''))) / char_length(${IMAGE_TEXT})`;
  // As prompt.ts picturesSent: every placeholder has a known path, or no classifier could ever see all the pictures.
  const known = (paths: SQLWrapper, text: SQLWrapper) => sql`coalesce(cardinality(${paths}), 0) = ${placeholders(text)} and not '' = any(coalesce(${paths}, '{}'))`;
  const scoped =
    scope === "pending"
      ? and(not(p.imageOnly), not(exists(skipped)), not(exists(classification(byAtLeast, eq(classifications.glossaryVer, v.glossaryVer)))))
      : scope === "images"
        ? and(
            or(sql`${p.ownText} like ${picture}`, sql`${p.quotedText} like ${picture}`),
            known(p.images, p.ownText),
            known(p.quotedImages, p.quotedText),
            not(exists(skipped)),
            not(exists(classification(byAtLeast, eq(classifications.imagesSeen, true), eq(classifications.glossaryVer, v.glossaryVer)))),
          )
        : and(
            scope === "reclassifyText" ? not(p.imageOnly) : undefined,
            exists(classification(inArray(classifications.classifier, CLASSIFIERS), ne(classifications.promptVer, v.promptVer), gte(classifications.stance, RECLASSIFY_MIN_STANCE))),
            not(exists(classification(byAtLeast, eq(classifications.promptVer, v.promptVer)))),
          );
  const rows = await db
    .select({ pid: p.pid, contentHash: p.contentHash, tid: p.tid, uid: p.uid })
    .from(p)
    .leftJoin(activity, eq(activity.uid, p.uid))
    .leftJoin(done, eq(done.uid, p.uid))
    .where(
      and(
        isNotNull(p.ownText),
        ne(sql`btrim(${p.ownText})`, ""),
        scoped,
        authors ? inArray(p.uid, mostActive(authors)) : undefined,
        not(optedOut(db, p.uid)),
        visibleBody(db, p.pid, p.tid),
        noneOf([p.pid, p.contentHash], exclude),
      ),
    )
    .orderBy(exists(classification()), group, round, desc(sql`coalesce(${activity.n}, 0)`), asc(p.uid), desc(p.postdate))
    .limit(limit);
  return rows;
}

export async function addTitleClassification(db: Db, t: { tid: number; contentHash: string; classifier: string; promptVer: string; model: string; pClaim: number }): Promise<void> {
  await db.insert(titleClassifications).values(t).onConflictDoNothing();
}

export async function addHotClassification(
  db: Db,
  h: { tid: number; pid: number; contentHash: string; subjectHash: string },
  v: Versions & { model: string },
  candidates: Candidate[],
  answers: HotAnswers,
): Promise<void> {
  await db.insert(hotClassifications).values({ ...h, ...v, candidates, answers }).onConflictDoNothing();
}

export interface NewClassification {
  pid: number;
  contentHash: string;
  termsHash: string;
  candidates: Candidate[];
  answers: ReplyAnswers;
  imagesSeen: boolean;
  why: string | null;
}

const stanceOf = (answers: ReplyAnswers) => Math.max(0, ...Object.values(answers.stances).flatMap((s) => [s.support, s.oppose]));

/**
 * A reclassification under the same versions replaces the earlier one: it is the same question asked again on purpose.
 */
export async function addClassification(db: Db, v: Versions & { model: string }, j: NewClassification): Promise<void> {
  const row = { ...j, ...v, stance: stanceOf(j.answers) };
  await db
    .insert(classifications)
    .values(row)
    .onConflictDoUpdate({
      target: [classifications.pid, classifications.contentHash, classifications.classifier, classifications.promptVer, classifications.termsHash],
      set: { glossaryVer: row.glossaryVer, model: row.model, candidates: row.candidates, answers: row.answers, imagesSeen: row.imagesSeen, why: row.why, stance: row.stance, createdAt: sql`now()` },
    });
}

/**
 * Marks classifications by `atLeast` whose candidates and glossary entries the current glossary leaves as they were as
 * current, so a glossary change asks nothing about them. Returns the (pid, content hash) pairs that had such a
 * classification. A lower-ranked classifier's classification confirms nothing: the reply is still pending for the
 * asking classifier. With `seen`, only classifications that saw the pictures are confirmed, for the images queue.
 */
export async function confirmTerms(db: Db, rows: { pid: number; contentHash: string; termsHash: string }[], glossaryVer: string, atLeast: string[], seen = false): Promise<Set<string>> {
  if (!rows.length) return new Set();
  const updated = await db
    .update(classifications)
    .set({ glossaryVer })
    .where(
      and(
        inArray(classifications.classifier, atLeast),
        seen ? eq(classifications.imagesSeen, true) : undefined,
        or(...rows.map((r) => and(eq(classifications.pid, r.pid), eq(classifications.contentHash, r.contentHash), eq(classifications.termsHash, r.termsHash)))),
      ),
    )
    .returning({ pid: classifications.pid, contentHash: classifications.contentHash });
  return new Set(updated.map((r) => `${r.pid}:${r.contentHash}`));
}

/**
 * Records replies the glossary finds no one in, and deletes their classifications under earlier glossaries: a corrected
 * glossary that takes away a wrong match takes away the classification built on it. Skips are dropped at the next
 * glossary version and the text at the purge, so the classification cannot wait to be outvoted later.
 */
export async function addSkipped(db: Db, rows: { pid: number; contentHash: string }[], glossaryVer: string): Promise<void> {
  if (!rows.length) return;
  await db.transaction(async (tx) => {
    await tx.insert(skippedReplies).values(rows.map((r) => ({ pid: r.pid, contentHash: r.contentHash, glossaryVer }))).onConflictDoNothing();
    await tx.delete(classifications).where(or(...rows.map((r) => and(eq(classifications.pid, r.pid), eq(classifications.contentHash, r.contentHash)))));
  });
}

/** US dollars an online classifier may spend per rolling day and per calendar month (UTC); unset = no cap. */
export interface Budget {
  dailyUsd?: number;
  monthlyUsd?: number;
}

/**
 * US dollars `classifier` spent, requests in flight counted at their most, in the rolling day and the UTC calendar
 * month.
 */
export async function spent(db: Db | Tx, classifier: string): Promise<{ day: number; month: number }> {
  const day = sql`now() - interval '1 day'`;
  const month = sql`date_trunc('month', now(), 'UTC')`;
  const [row] = await db
    .select({
      day: sum(sql`case when ${modelRequests.createdAt} > ${day} then ${modelRequests.usd} end`),
      month: sum(sql`case when ${modelRequests.createdAt} >= ${month} then ${modelRequests.usd} end`),
    })
    .from(modelRequests)
    .where(and(eq(modelRequests.classifier, classifier), gt(modelRequests.createdAt, sql`least(${day}, ${month})`)));
  return { day: Number(row?.day ?? 0), month: Number(row?.month ?? 0) };
}

/**
 * Records a request about to be sent, at `usd`, the most it can cost, and returns its id; null when that would take the
 * spend past `budget`. A lock per classifier orders reservations, so concurrent ones each count the others.
 */
export async function reserveRequest(db: Db, classifier: string, usd: number, budget: Budget): Promise<number | null> {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`model_requests:${classifier}`}))`);
    const s = await spent(tx, classifier);
    if ((budget.dailyUsd !== undefined && s.day + usd > budget.dailyUsd) || (budget.monthlyUsd !== undefined && s.month + usd > budget.monthlyUsd)) return null;
    const [row] = await tx.insert(modelRequests).values({ classifier, inputTokens: 0, outputTokens: 0, usd }).returning({ id: modelRequests.id });
    return row!.id;
  });
}

/** What reserved request `id` cost, once the response says. */
export async function settleRequest(db: Db, id: number, usage: { inputTokens: number; outputTokens: number; usd: number }): Promise<void> {
  await db.update(modelRequests).set(usage).where(eq(modelRequests.id, id));
}

/** Drops reserved request `id`, which was not billed. */
export async function dropRequest(db: Db, id: number): Promise<void> {
  await db.delete(modelRequests).where(eq(modelRequests.id, id));
}
