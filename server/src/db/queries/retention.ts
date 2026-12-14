import { and, eq, isNotNull, lt, lte, ne, not, notExists, sql } from "drizzle-orm";
import type { Quorum } from "../../config.ts";
import type { Db } from "../client.ts";
import { hotReplies, modelRequests, classifications, optouts, overrides, posts, skippedReplies, threadFields, usedChallenges, userNames } from "../schema.ts";
import { anyOptedOut } from "./installs.ts";
import { reached } from "./observations.ts";

/**
 * Raw text, with its picture paths and the reasons classifiers gave about it, is kept only for re-classification after
 * a prompt or glossary change, and only this long. Labeled replies keep the slice classifiers were shown
 * (overrides.item).
 */
const TEXT_RETENTION_SEC = 30 * 86400;
const UNVERIFIED_NAME_SEC = 30 * 86400;

export async function purgeExpired(db: Db, nowSec: number, glossaryVer: string, quorum: Quorum): Promise<void> {
  const cutoff = new Date((nowSec - TEXT_RETENTION_SEC) * 1000);
  const now = new Date(nowSec * 1000);
  await db
    .update(posts)
    .set({ ownText: null, quotedText: null, images: null, quotedImages: null })
    .where(and(lt(posts.firstSeen, cutoff), isNotNull(posts.ownText)));
  const textKept = db
    .select()
    .from(posts)
    .where(and(eq(posts.pid, classifications.pid), eq(posts.contentHash, classifications.contentHash), isNotNull(posts.ownText)));
  await db.update(classifications).set({ why: null }).where(and(isNotNull(classifications.why), notExists(textKept)));
  await db.update(hotReplies).set({ text: null }).where(and(lt(hotReplies.firstSeen, cutoff), isNotNull(hotReplies.text)));
  // A thread's title stays while the thread is still being read: new replies need it as context.
  await db.update(threadFields).set({ value: null, uid: null }).where(and(lt(threadFields.lastSeen, cutoff), isNotNull(threadFields.value)));
  await db.delete(usedChallenges).where(lt(usedChallenges.expiresAt, now));
  const stale = new Date((nowSec - UNVERIFIED_NAME_SEC) * 1000);
  await db.delete(userNames).where(and(lte(userNames.lastSeen, stale), not(reached(userNames, quorum))));
  // optOut drops these itself; this catches a slice frozen by a correction saved while the opt-out went through.
  await db.update(overrides).set({ item: null, itemUids: null }).where(and(isNotNull(overrides.item), anyOptedOut(db, overrides.itemUids)));
  await db.delete(optouts).where(lt(optouts.expiresAt, now));
  // The budget counts the rolling day and the calendar month (classifications.ts spent).
  await db.delete(modelRequests).where(lt(modelRequests.createdAt, sql`least(to_timestamp(${nowSec}) - interval '1 day', date_trunc('month', to_timestamp(${nowSec}), 'UTC'))`));
  // A reply skipped under another glossary version is looked at again under the current one anyway.
  await db.delete(skippedReplies).where(ne(skippedReplies.glossaryVer, glossaryVer));
}
