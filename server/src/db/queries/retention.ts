import { and, eq, inArray, isNotNull, isNull, lt, lte, ne, notExists, sql } from "drizzle-orm";
import type { Db } from "../client.ts";
import { hotReplies, modelRequests, classifications, optouts, posts, skippedReplies, threadFields, usedChallenges, userNames } from "../schema.ts";
import { dropWithdrawnItems, UNKNOWN_OPENING, withFrozenItems, withholdUnverifiableItems } from "./installs.ts";

export const TEXT_RETENTION_SEC = 30 * 86400;
const UNVERIFIED_NAME_SEC = 30 * 86400;

export async function purgeExpired(db: Db, nowSec: number, glossaryVer: string): Promise<void> {
  const cutoff = new Date((nowSec - TEXT_RETENTION_SEC) * 1000);
  const now = new Date(nowSec * 1000);
  await withFrozenItems(db, async tx => {
    // Without the quoted text, more versions may qualify as the source of a legacy sample.
    await tx
      .update(posts)
      .set({ ownText: null, quotedText: null, images: null, quotedImages: null })
      .where(and(lt(posts.firstSeen, cutoff), isNotNull(posts.ownText)));
    await dropWithdrawnItems(tx);
    await withholdUnverifiableItems(tx, cutoff);
    // Do not expose newer excerpts or quotes when the last warning about their author expires.
    const retiring = and(eq(threadFields.contentHash, UNKNOWN_OPENING), lt(threadFields.lastSeen, cutoff));
    const uncertain = tx.select({ tid: threadFields.tid }).from(threadFields).where(retiring);
    await tx.update(threadFields).set({ value: null, uid: null }).where(and(
      eq(threadFields.field, "op_excerpt"), isNotNull(threadFields.value), inArray(threadFields.tid, uncertain),
    ));
    await tx.update(posts).set({ quotedText: null, quotedImages: null }).where(and(
      eq(posts.quotedPid, 0), isNotNull(posts.quotedText), inArray(posts.tid, uncertain),
    ));
    await tx.delete(threadFields).where(retiring);
    // A thread's title stays while the thread is still being read: new replies need it as context.
    await tx.update(threadFields).set({ value: null, uid: null }).where(and(lt(threadFields.lastSeen, cutoff), isNotNull(threadFields.value)));
    await tx.delete(optouts).where(lt(optouts.expiresAt, now));
  });
  const textKept = db
    .select()
    .from(posts)
    .where(and(eq(posts.pid, classifications.pid), eq(posts.contentHash, classifications.contentHash), isNotNull(posts.ownText)));
  await db.update(classifications).set({ why: null }).where(and(isNotNull(classifications.why), notExists(textKept)));
  await db.update(hotReplies).set({ text: null }).where(and(lt(hotReplies.firstSeen, cutoff), isNotNull(hotReplies.text)));
  await db.delete(usedChallenges).where(lt(usedChallenges.expiresAt, now));
  const stale = new Date((nowSec - UNVERIFIED_NAME_SEC) * 1000);
  await db.delete(userNames).where(and(lte(userNames.lastSeen, stale), isNull(userNames.verifiedAt)));
  // The budget counts the rolling day and the calendar month (classifications.ts spent).
  await db.delete(modelRequests).where(lt(modelRequests.createdAt, sql`least(to_timestamp(${nowSec}) - interval '1 day', date_trunc('month', to_timestamp(${nowSec}), 'UTC'))`));
  // A reply skipped under another glossary version is looked at again under the current one anyway.
  await db.delete(skippedReplies).where(ne(skippedReplies.glossaryVer, glossaryVer));
}
