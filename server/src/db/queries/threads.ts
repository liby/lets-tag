import { and, asc, desc, eq, exists, inArray, isNotNull, isNull, not, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { HotAnswers } from "../../answers.ts";
import type { Quorum } from "../../config.ts";
import type { Candidate } from "../../glossary.ts";
import type { FloorRow } from "../../slice.ts";
import type { Db, Tx } from "../client.ts";
import { hotClassifications, hotReplies, posts, threadFields, titleClassifications } from "../schema.ts";
import { anyOptedOut, optedOut, quoteSources, unknownOpening } from "./installs.ts";
import { listedRank } from "./classifications.ts";
import { hotWinners, mostObserved, postWinners, titleFirst } from "./observations.ts";

/** A uid array as the driver returns it, which can carry bigints as strings. */
const uidArray = (a: (string | number)[]) => a.map(Number);

export interface ThreadContext {
  fid: number;
  subject: string | null;
  subjectHash: string | null;
  /** Left out, with its authors, while any of them is opted out. */
  opExcerpt: string | null;
  /** Every author readers named for the opening post; it has one only when they agree. */
  opUids: number[];
  /** Of the current subject, by the best listed classifier. Null if not classified yet. */
  pClaim: number | null;
}

/**
 * Each thread's title (as titleFirst picks it) and most observed excerpt, and the board of its most recently seen
 * winning reply; quorum is enforced on the replies, not on the title and excerpt. Threads with no quorum-reached reply
 * are missing.
 */
export async function threadContexts(db: Db | Tx, quorum: Quorum, tids: number[]): Promise<Map<number, ThreadContext>> {
  if (tids.length === 0) return new Map();
  const field = (name: "subject" | "op_excerpt") =>
    db
      .selectDistinctOn([threadFields.tid], { tid: threadFields.tid, contentHash: threadFields.contentHash, value: threadFields.value })
      .from(threadFields)
      .where(and(eq(threadFields.field, name), inArray(threadFields.tid, tids)))
      .orderBy(threadFields.tid, ...(name === "subject" ? titleFirst(quorum) : mostObserved(threadFields)))
      .as(name);
  const v = postWinners(
    db.selectDistinctOn([posts.pid], { tid: posts.tid, fid: posts.fid, lastSeen: posts.lastSeen }).from(posts).$dynamic(),
    quorum,
    db.select({ pid: posts.pid }).from(posts).where(inArray(posts.tid, tids)),
  ).as("v");
  const board = db.selectDistinctOn([v.tid], { tid: v.tid, fid: v.fid }).from(v).where(inArray(v.tid, tids)).orderBy(v.tid, desc(v.lastSeen)).as("board");
  const subject = field("subject");
  const excerpt = field("op_excerpt");
  const opRow = alias(threadFields, "op_row");
  const opUids = sql<number[]>`array(${db
    .selectDistinct({ uid: opRow.uid })
    .from(opRow)
    .where(and(eq(opRow.tid, board.tid), eq(opRow.field, "op_excerpt"), isNotNull(opRow.uid)))})`.mapWith(uidArray);
  const rank = listedRank(titleClassifications.classifier);
  const claim = db
    .select({ pClaim: titleClassifications.pClaim })
    .from(titleClassifications)
    .where(
      and(
        eq(titleClassifications.tid, board.tid),
        eq(titleClassifications.contentHash, subject.contentHash),
        isNotNull(rank),
      ),
    )
    .orderBy(asc(rank), desc(titleClassifications.createdAt))
    .limit(1)
    .as("claim");
  const rows = await db
    .select({
      tid: board.tid,
      fid: board.fid,
      subject: subject.value,
      subjectHash: subject.contentHash,
      opExcerpt: excerpt.value,
      opUids,
      opHidden: or(unknownOpening(board.tid), anyOptedOut(db, opUids))!,
      pClaim: claim.pClaim,
    })
    .from(board)
    .leftJoin(subject, eq(subject.tid, board.tid))
    .leftJoin(excerpt, eq(excerpt.tid, board.tid))
    .leftJoinLateral(claim, sql`true`);
  return new Map(
    rows.map(({ tid, opHidden, ...ctx }) => {
      const op = opHidden ? { opExcerpt: null, opUids: [] } : {};
      return [tid, { ...ctx, ...op }];
    }),
  );
}

export interface HotRow {
  pid: number;
  imageOnly: boolean;
  /** The text was empty, or the author opted out: nothing will be classified. */
  nothingToClassify: boolean;
  /** The text was purged: what is still missing will never be answered. */
  textGone: boolean;
  /** Under `subjectHash`, by the best listed classifier: under the current glossary if it has one, else its latest. */
  classification: { candidates: Candidate[]; answers: HotAnswers } | null;
}

/** The winning versions of hot replies `pids` in thread `tid`; a pid whose versions reached no quorum is missing. */
export async function hotRows(db: Db, quorum: Quorum, tid: number, pids: number[], subjectHash: string | null, glossaryVer: string): Promise<HotRow[]> {
  if (pids.length === 0) return [];
  const v = hotWinners(
    db
      .selectDistinctOn([hotReplies.tid, hotReplies.pid], {
        tid: hotReplies.tid,
        pid: hotReplies.pid,
        contentHash: hotReplies.contentHash,
        uid: hotReplies.uid,
        text: hotReplies.text,
        imageOnly: hotReplies.imageOnly,
      })
      .from(hotReplies)
      .$dynamic(),
    quorum,
    and(eq(hotReplies.tid, tid), inArray(hotReplies.pid, pids)),
  ).as("v");
  const rank = listedRank(hotClassifications.classifier);
  const j = db
    .select({ candidates: hotClassifications.candidates, answers: hotClassifications.answers })
    .from(hotClassifications)
    .where(
      and(eq(hotClassifications.tid, v.tid), eq(hotClassifications.pid, v.pid), eq(hotClassifications.contentHash, v.contentHash), eq(hotClassifications.subjectHash, subjectHash ?? ""), isNotNull(rank)),
    )
    .orderBy(asc(rank), desc(sql`${hotClassifications.glossaryVer} = ${glossaryVer}`), desc(hotClassifications.createdAt))
    .limit(1)
    .as("j");
  const rows = await db
    .select({
      pid: v.pid,
      imageOnly: v.imageOnly,
      nothingToClassify: sql<boolean>`${or(eq(sql`btrim(coalesce(${v.text}, 'x'))`, ""), optedOut(db, v.uid))}`,
      textGone: sql<boolean>`${isNull(v.text)}`,
      candidates: j.candidates,
      answers: j.answers,
    })
    .from(v)
    .leftJoinLateral(j, sql`true`);
  return rows.map(({ candidates, answers, ...r }) => ({ ...r, classification: candidates && answers ? { candidates, answers } : null }));
}

/**
 * The stored floors of threads `tids` that still have text, each pid's winning version, by thread; floors of authors
 * who opted out are left out, so they are neither classified nor shown as context.
 */
export async function threadFloors(db: Db | Tx, quorum: Quorum, tids: number[]): Promise<Map<number, FloorRow[]>> {
  const out = new Map<number, FloorRow[]>();
  if (tids.length === 0) return out;
  const v = postWinners(
    db
      .selectDistinctOn([posts.pid], {
        pid: posts.pid,
        contentHash: posts.contentHash,
        tid: posts.tid,
        uid: posts.uid,
        lou: posts.lou,
        postdate: posts.postdate,
        ownText: posts.ownText,
        quotedText: posts.quotedText,
        quotedPid: posts.quotedPid,
        quotedUid: posts.quotedUid,
        images: posts.images,
        quotedImages: posts.quotedImages,
      })
      .from(posts)
      .$dynamic(),
    quorum,
    db.select({ pid: posts.pid }).from(posts).where(and(inArray(posts.tid, tids), isNotNull(posts.ownText))),
  ).as("v");
  // Every author named for a quote: by the quoting floor's observation, and by the stored versions of the quoted pid.
  // The quote has an author only when they agree, and is hidden while any of them is opted out.
  const sourceUids = sql`select uid from (${quoteSources()}) src where src.pid = ${v.quotedPid}`;
  const quotedUids = sql<number[]>`array(select distinct u from (select ${v.quotedUid} as u union ${sourceUids}) n where u is not null)`.mapWith(uidArray);
  const rows = await db
    .select({
      pid: v.pid,
      contentHash: v.contentHash,
      tid: v.tid,
      uid: v.uid,
      lou: v.lou,
      postdate: v.postdate,
      ownText: v.ownText,
      quotedText: v.quotedText,
      quotedPid: v.quotedPid,
      quotedUids,
      images: v.images,
      quotedImages: v.quotedImages,
      quoteHidden: anyOptedOut(db, quotedUids),
    })
    .from(v)
    .where(and(isNotNull(v.ownText), not(optedOut(db, v.uid))));
  for (const { quoteHidden, ...r } of rows) {
    const list = out.get(r.tid) ?? [];
    out.set(r.tid, list);
    const quote = quoteHidden
      ? { quotedText: null, quotedPid: null, quotedUids: [], quotedImages: [] }
      : { quotedText: r.quotedText, quotedPid: r.quotedPid, quotedUids: r.quotedUids, quotedImages: r.quotedImages ?? [] };
    list.push({ ...r, ...quote, quoteHidden: !!quoteHidden && r.quotedText !== null, postdate: r.postdate.getTime() / 1000, ownText: r.ownText!, images: r.images ?? [] });
  }
  return out;
}
