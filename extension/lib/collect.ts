import { BOARDS, NAME_MAX, type HotObservation, type ReplyObservation, type ThreadObservation } from "@lets-tag/shared";
import type { PageData } from "./messages.ts";
import { hotText, parseContent } from "./parse.ts";

/** A named poster's floor on the page, where the tags and the card attach. */
export interface Floor {
  i: number;
  uid: number;
  lou: number;
  author: HTMLElement;
  nameLine: Element;
}

/** Reads the page's floors from NGA's markup, and what the page contributes to the shared table. */
export function collect(page: PageData): { floors: Floor[]; anonymousReplies: number; obs: ThreadObservation } {
  const floors: Floor[] = [];
  const replies: ReplyObservation[] = [];
  let opExcerpt = "";
  let opUid: number | null = null;
  let opName: string | undefined;
  let anonymousReplies = 0;
  for (const p of page.posts) {
    const content = document.getElementById(`postcontent${p.i}`);
    const author = document.getElementById(`postauthor${p.i}`);
    if (!content || !author) continue;
    const lou = Number(document.querySelector(`a[name="l${p.i}"]`)?.textContent?.replace("#", ""));
    if (p.uid <= 0) {
      if (lou !== 0) anonymousReplies++;
      continue; // anonymous floors: one hash per thread, cannot tell people apart
    }
    if (p.orgFid !== null && !BOARDS.has(p.orgFid)) continue; // cross-board collection floors
    if (!Number.isInteger(lou)) continue;
    const nameLine = author.parentElement;
    if (nameLine) floors.push({ i: p.i, uid: p.uid, lou, author, nameLine });
    const text = author.textContent.trim();
    const name = text && text.length <= NAME_MAX && !/^UID\d+$/.test(text) ? text : undefined;
    const c = parseContent(content);
    if (lou === 0) {
      opExcerpt = c.own_text.slice(0, 300);
      opUid = p.uid;
      opName = name;
    }
    if (p.pid === 0) continue; // the opening post has no pid of its own; it only provides the excerpt
    replies.push({ pid: p.pid, uid: p.uid, name, lou, postdate: p.postTime, own_text: c.own_text, quoted: c.quoted, image_only: c.image_only, images: c.images });
  }

  const hot: HotObservation[] = [];
  for (const { pid, uid } of page.hot) {
    const box = document.getElementById(`postcomment__${pid}`);
    if (box && uid > 0) hot.push({ pid, uid, ...hotText(box) });
  }

  const subject = (document.getElementById("postsubject0")?.textContent ?? document.title.replace(/\s*NGA玩家社区\s*$/, "")).trim().slice(0, 200);
  const obs = { tid: page.tid, fid: page.fid, subject, op_excerpt: opExcerpt, op_uid: opUid, op_name: opName, page: page.page, pages_total: page.pages, replies, hot };
  return { floors, anonymousReplies, obs };
}
