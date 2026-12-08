import { defineContentScript } from "wxt/utils/define-content-script";
import { NGA_MATCHES, PAGE_MESSAGE, PAGE_REQUEST } from "../lib/config.ts";
import type { PageData } from "../lib/messages.ts";

interface NgaPost {
  pid?: number;
  pAid?: string | number;
  postTime?: number;
  orgFid?: string | number;
}
interface NgaWindow {
  commonui?: { postArg?: { def?: { tid?: number; fid?: number }; data?: Record<string, NgaPost> } };
  __PAGE?: Record<string, unknown>;
}

/** Reads per-floor metadata that only exists in page variables (`commonui.postArg`, `__PAGE`) and hands it to the isolated script. */
export default defineContentScript({
  matches: NGA_MATCHES,
  world: "MAIN",
  runAt: "document_idle",
  main() {
    const read = (): PageData | null => {
      const w = window as unknown as NgaWindow;
      const def = w.commonui?.postArg?.def;
      const data = w.commonui?.postArg?.data;
      if (!def?.tid || def.fid === undefined || !data) return null;
      const posts: PageData["posts"] = [];
      const hot: PageData["hot"] = [];
      // Numeric keys are the floors on this page, `__pid` keys NGA's hot replies (in its order), `_pid` keys comments.
      for (const [key, p] of Object.entries(data)) {
        if (/^__\d+$/.test(key) && p.pid) hot.push({ pid: Number(p.pid), uid: Number(p.pAid) });
        if (!/^\d+$/.test(key) || p.pid === undefined || p.postTime === undefined) continue;
        posts.push({
          i: Number(key),
          pid: Number(p.pid),
          uid: Number(p.pAid),
          postTime: Number(p.postTime),
          orgFid: p.orgFid === "" || p.orgFid === undefined ? null : Number(p.orgFid),
        });
      }
      const pageVar = w.__PAGE ?? {};
      return { tid: def.tid, fid: def.fid, pages: Number(pageVar[1]) || 1, page: Number(pageVar[2]) || 1, posts, hot };
    };
    // NGA opens threads and their pages in place (pushState, then a new `#m_posts`), so one load of this script sees many
    // pages: each new posts container is announced once its `postArg` describes it, and its removal is announced too.
    let posted: Element | null = null;
    const post = (again: boolean): void => {
      const container = document.getElementById("m_posts");
      if (!container) {
        if (posted) window.postMessage({ source: PAGE_MESSAGE, payload: null }, location.origin);
        posted = null;
        return;
      }
      if (container === posted && !again) return;
      const payload = read();
      if (!payload) return;
      // Until NGA refills `postArg`, it still describes the page being replaced.
      const anchored = payload.posts.find((p) => p.pid > 0);
      if (anchored && container.querySelector('[id$="Anchor"]') && !document.getElementById(`pid${anchored.pid}Anchor`)) return;
      posted = container;
      window.postMessage({ source: PAGE_MESSAGE, payload }, location.origin);
    };
    window.addEventListener("message", (e) => {
      if (e.source === window && e.data?.source === PAGE_REQUEST) post(true);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(() => post(false), 200);
    }).observe(document.documentElement, { childList: true, subtree: true });
    post(false);
  },
});
