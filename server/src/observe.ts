import { createHash } from "node:crypto";
import { authorName, BOARDS, IMAGE_TEXT, type HotObservation, type ObserveRequest, type ReplyObservation } from "@lets-tag/shared";
import type { Quorum } from "./config.ts";
import type { Db } from "./db/client.ts";
import { addObservations, type Observations } from "./db/queries/observations.ts";

/** A reply dated further ahead of the server clock than this is dropped. */
const MAX_CLOCK_AHEAD_SEC = 86400;

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** NGA's attachment hosts; a picture anywhere else is stored as "" and never fetched. */
const PICTURE_HOSTS = new Set(["img.nga.178.com", "img.nga.cn"]);
const ATTACHMENTS = "/attachments/";

/** The attachment path of each picture address, "" for one not on NGA's attachment hosts; null when none were sent. */
function picturePaths(urls: string[] | undefined): string[] | null {
  if (!urls) return null;
  return urls.map((u) => {
    try {
      const url = new URL(u, "https://img.nga.178.com");
      return url.protocol === "https:" && PICTURE_HOSTS.has(url.hostname) && url.pathname.startsWith(ATTACHMENTS) ? url.pathname.slice(ATTACHMENTS.length) : "";
    } catch {
      return "";
    }
  });
}

/**
 * The author ID, thread and board count toward quorum. A rename must not split a reply's votes.
 * Changing the fields re-versions every stored reply.
 */
function contentHash(t: { tid: number; fid: number }, r: ReplyObservation, images: string[] | null, quotedImages: string[] | null): string {
  const fields: unknown[] = [t.tid, t.fid, r.uid, r.lou, r.postdate, r.image_only, r.own_text, r.quoted?.pid ?? null, r.quoted?.uid ?? null, r.quoted?.text ?? null];
  // Appended only when there are pictures, so a reply without any keeps the hash it had before addresses were sent.
  if (images?.length || quotedImages?.length) fields.push(images, quotedImages);
  return sha256(JSON.stringify(fields));
}

/** One version of a hot reply: who wrote it and what NGA's hot reply box shows. */
function hotContentHash(h: HotObservation): string {
  return sha256(JSON.stringify([h.uid, h.image_only, h.text]));
}

/** Stores one upload. Threads outside BOARDS are ignored. */
export async function ingest(db: Db, install: string, req: ObserveRequest, nowSec: number, quorum: Quorum): Promise<void> {
  const o: Observations = { fields: [], hot: [], posts: [], names: [], unretained: [] };
  function recordName(uid: number, raw?: string) {
    const name = authorName(raw);
    if (name) o.names.push({ uid, name });
  }
  for (const t of req.batch) {
    if (!BOARDS.has(t.fid)) continue;
    if (t.op_uid) recordName(t.op_uid, t.op_name);
    o.fields.push({ tid: t.tid, field: "subject", contentHash: sha256(t.subject), value: t.subject });
    // Readers who disagree on who wrote the opening post report different versions of it.
    if (t.op_excerpt.trim()) o.fields.push({ tid: t.tid, field: "op_excerpt", contentHash: sha256(JSON.stringify([t.op_uid, t.op_excerpt])), value: t.op_excerpt, uid: t.op_uid });
    else if (t.op_uid) o.unretained.push({ tid: t.tid, uid: t.op_uid });
    for (const h of t.hot) o.hot.push({ tid: t.tid, pid: h.pid, contentHash: hotContentHash(h), uid: h.uid, text: h.text, imageOnly: h.image_only });
    for (const r of t.replies) {
      if (r.postdate > nowSec + MAX_CLOCK_AHEAD_SEC) continue;
      recordName(r.uid, r.name);
      const images = picturePaths(r.images);
      const quotedImages = picturePaths(r.quoted?.images);
      o.posts.push({
        pid: r.pid,
        contentHash: contentHash(t, r, images, quotedImages),
        tid: t.tid,
        fid: t.fid,
        uid: r.uid,
        postdate: new Date(r.postdate * 1000),
        ownText: r.own_text,
        // The same words with different pictures are different statements, so they are not counted once as a repost.
        textHash: images?.some((p) => p !== "") ? sha256(JSON.stringify([r.own_text, images])) : sha256(r.own_text),
        quotedText: r.quoted?.text ?? null,
        lou: r.lou,
        quotedPid: r.quoted?.pid ?? null,
        quotedUid: r.quoted?.uid ?? null,
        images,
        quotedImages,
        imageOnly: r.image_only,
        hasImage: r.own_text.includes(IMAGE_TEXT),
      });
    }
  }
  await addObservations(db, install, o, quorum);
}
