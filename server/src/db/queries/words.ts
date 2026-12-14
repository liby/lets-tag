import { BOARDS, WORD_POSTS_MAX, type UserWords } from "@lets-tag/shared";
import { and, desc, eq, gt, gte, inArray, isNotNull, not, notExists, sql, type SQLWrapper } from "drizzle-orm";
import { MAX_AGE_SEC } from "../../aggregate.ts";
import type { Quorum } from "../../config.ts";
import type { Vocabulary } from "../../words.ts";
import type { Db } from "../client.ts";
import { posts, postWords, userCards } from "../schema.ts";
import { optedOut } from "./installs.ts";
import { postWinners } from "./observations.ts";
import { TEXT_RETENTION_SEC } from "./retention.ts";

const BATCH = 500;

function winners(db: Db, quorum: Quorum, pids: SQLWrapper) {
  return postWinners(db.selectDistinctOn([posts.pid], {
    pid: posts.pid, contentHash: posts.contentHash, uid: posts.uid, tid: posts.tid, fid: posts.fid,
    postdate: posts.postdate, ownText: posts.ownText, firstSeen: posts.firstSeen, imageOnly: posts.imageOnly,
  }).from(posts).$dynamic(), quorum, pids).as("winner");
}

function eligible(v: ReturnType<typeof winners>, now: number) {
  return and(inArray(v.fid, [...BOARDS.keys()]), gte(v.postdate, new Date((now - MAX_AGE_SEC) * 1000)));
}

export async function extractWords(db: Db, quorum: Quorum, vocab: Vocabulary, now: number) {
  let after = 0;
  for (;;) {
    const pending = db.select({ pid: posts.pid }).from(posts).where(and(gt(posts.pid, after), isNotNull(posts.ownText)));
    const v = winners(db, quorum, pending);
    const done = db.select().from(postWords)
      .where(and(eq(postWords.pid, v.pid), eq(postWords.contentHash, v.contentHash), eq(postWords.vocabularyVer, vocab.version)));
    const rows = await db.select({ pid: v.pid, uid: v.uid, contentHash: v.contentHash, own: v.ownText }).from(v)
      .where(and(eligible(v, now), notExists(done), isNotNull(v.ownText), not(v.imageOnly)))
      .orderBy(v.pid).limit(BATCH);
    if (!rows.length) return;
    const values = rows.flatMap(({ own, ...row }) => {
      const words = vocab.extract(own!);
      return words ? [{ ...row, vocabularyVer: vocab.version, words }] : [];
    });
    if (values.length) {
      await db.insert(postWords).values(values).onConflictDoUpdate({
        target: [postWords.pid, postWords.contentHash],
        set: { vocabularyVer: vocab.version, words: sql`excluded.words` },
      });
    }
    if (rows.length < BATCH) return;
    after = rows.at(-1)!.pid;
  }
}

export async function userWords(db: Db, quorum: Quorum, vocab: Vocabulary, uid: number, now: number): Promise<UserWords> {
  const pids = db.select({ pid: postWords.pid }).from(postWords).where(eq(postWords.uid, uid));
  const v = winners(db, quorum, pids);
  const cutoff = new Date((now - TEXT_RETENTION_SEC) * 1000);
  const rows = await db.select({
    pid: v.pid, tid: v.tid, postdate: v.postdate, words: postWords.words, version: postWords.vocabularyVer,
    own: sql<string | null>`case when ${v.firstSeen} > ${cutoff.toISOString()} then ${v.ownText} end`,
  }).from(v)
    .innerJoin(postWords, and(eq(postWords.pid, v.pid), eq(postWords.contentHash, v.contentHash)))
    .innerJoin(userCards, eq(userCards.uid, v.uid))
    .where(and(eq(v.uid, uid), eligible(v, now), not(optedOut(db, v.uid))))
    .orderBy(desc(v.postdate), desc(v.pid));

  const selected: typeof rows = [];
  const byText = new Map<string, UserWords["words"][number]>();
  for (const r of rows) {
    let referenced = false;
    // A lookup can arrive before the first index refresh after a glossary change.
    const indexed = r.own && r.version !== vocab.version ? vocab.extract(r.own) ?? [] : r.words;
    for (const word of indexed) {
      let entry = byText.get(word.text);
      if (!entry) {
        entry = { ...word, n: 0, posts: [] };
        byText.set(word.text, entry);
      }
      entry.n++;
      if (entry.n > WORD_POSTS_MAX) continue;
      entry.posts.push(selected.length);
      referenced = true;
    }
    if (referenced) selected.push(r);
  }
  const words = [...byText.values()].sort((a, b) => b.n - a.n);
  const wordIndex = new Map(words.map((word, i) => [word.text, i]));
  return {
    replies: rows.length,
    words,
    posts: selected.map((r) => ({
      pid: r.pid, tid: r.tid, posted_at: r.postdate.getTime() / 1000,
      excerpts: r.own ? vocab.excerpts(r.own, wordIndex) : [],
    })),
  };
}
