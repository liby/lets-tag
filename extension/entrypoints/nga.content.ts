import { defineContentScript } from "wxt/utils/define-content-script";
import { z } from "zod";
import { BOARDS, cardStatus, type ThreadHot } from "@lets-tag/shared";
import { hoverCard, renderCard } from "../lib/card.ts";
import { collect, type Floor } from "../lib/collect.ts";
import { NGA_MATCHES, PAGE_MESSAGE, PAGE_REQUEST } from "../lib/config.ts";
import { fetchHaunts, type Haunts } from "../lib/haunts.ts";
import { lookupUsers, PageData, send } from "../lib/messages.ts";
import { hidden, notes, settings, update } from "../lib/settings.ts";
import { hotSwitch, keyedHosts, OFFLINE, renderBar, renderHotLine, renderTags, type HostItem } from "../lib/ui.ts";
import { floorTags, headcount, hotLine } from "../lib/view.ts";

export default defineContentScript({
  matches: NGA_MATCHES,
  runAt: "document_idle",
  main(ctx) {
    // Extension contexts forbid eval, so zod's JIT probe would only leave a CSP violation report behind.
    z.config({ jitless: true });
    // Looked up once per user per tab, sharing a lookup still under way; a failed lookup can be asked again.
    const haunts = new Map<number, Haunts>();
    const hauntsAsked = new Map<number, Promise<Haunts>>();
    // The thread whose hot replies the reader opened: they stay open when NGA swaps the same page back in.
    let hotTid: number | null = null;
    // NGA swaps pages in place (page-data.content.ts): each posts container gets one run, and the previous run's card,
    // bar and storage watchers go with it.
    let shown: Element | null = null;
    let current: PageData | null = null;
    // Whether a run is showing the current page or on its way to it.
    let live = false;
    let run = 0;
    let stop: (() => void) | undefined;
    const leave = () => {
      run++;
      live = false;
      stop?.();
      stop = undefined;
    };
    const start = () => {
      leave();
      if (!current) return;
      live = true;
      void show(current, run);
    };
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window || e.data?.source !== PAGE_MESSAGE) return;
      if (e.data.payload === null) {
        shown = null;
        current = null;
        leave();
        return;
      }
      const parsed = PageData.safeParse(e.data.payload);
      const container = document.getElementById("m_posts");
      if (!parsed.success || !container || container === shown) return;
      shown = container;
      current = parsed.data;
      start();
    };
    ctx.addEventListener(window, "message", onMessage);
    // Switching the page's board off takes the extension off the page at any point of a run, and on again brings it back.
    const unwatchBoards = settings.watch((v) => {
      if (!current) return;
      const on = v.boards.includes(current.fid);
      if (!on && live) leave();
      else if (on && !live) start();
    });
    ctx.onInvalidated(() => {
      unwatchBoards();
      leave();
    });
    window.postMessage({ source: PAGE_REQUEST }, location.origin);

    async function show(page: PageData, id: number): Promise<void> {
      let s = await settings.getValue();
      if (id !== run) return;
      if (!BOARDS.has(page.fid) || !s.boards.includes(page.fid)) {
        live = false;
        return;
      }

      const { floors, anonymousReplies, obs } = collect(page);
      // A single-reply view (`read.php?pid=`, where evidence links lead) shows that reply as floor `#0` on a page-less
      // page, so its observation would claim the reply is the opening post and replace the queued view of page 1.
      const singleReply = new URLSearchParams(location.search).has("pid");
      if ((obs.replies.length || obs.hot.length) && !singleReply) void send({ type: "observe", obs });

      const uids = [...new Set(floors.map((f) => f.uid))];
      const { users, pending } = await lookupUsers(uids);
      if (id !== run) return;
      const [latest, savedNotes, savedHidden] = await Promise.all([settings.getValue(), notes.getValue(), hidden.getValue()]);
      if (id !== run) return;
      s = latest;
      let myNotes = savedNotes;
      let hiddenSet = new Set(savedHidden);
      let hot: ThreadHot | null | undefined;
      let hotOpen = hotTid === page.tid;
      // Anonymous hot replies are never uploaded, so they never get classified either.
      const hotPids = page.hot.filter((h) => h.uid > 0).map((h) => h.pid);

      const heading = hotPids.length && document.querySelector("#hightlight_for_0 > h4");
      const hotButton = heading ? hotSwitch(heading, toggleHot) : null;

      const card = hoverCard();
      const cardContent = (f: Floor): HTMLElement =>
        renderCard({
          uid: f.uid,
          name: f.author.textContent?.trim() || `UID:${f.uid}`,
          user: users[f.uid] ?? pending?.then((found) => found[f.uid]),
          showMid: s.showMid,
          note: myNotes[f.uid] ?? "",
          hidden: hiddenSet.has(f.uid),
          haunts: haunts.get(f.uid),
          actions: {
            haunts: () => {
              let asked = hauntsAsked.get(f.uid);
              if (!asked) {
                asked = fetchHaunts(f.uid).then((x) => {
                  hauntsAsked.delete(f.uid);
                  if (!("error" in x)) haunts.set(f.uid, x);
                  return x;
                });
                hauntsAsked.set(f.uid, asked);
              }
              return asked;
            },
            saveNote: (text) =>
              void update(notes, (current) => {
                const next = { ...current };
                if (text) next[f.uid] = text;
                else delete next[f.uid];
                return next;
              }),
            feedback: (req) => send({ type: "feedback", req }),
            optout: () => send({ type: "optout", uid: f.uid }),
            // The open card was built from the old set, and the storage watcher only redraws the floors and bar,
            // so the card itself closes on hiding and shows the full content again on restoring.
            setHidden: (on) => {
              hiddenSet = new Set(hiddenSet);
              if (on) hiddenSet.add(f.uid);
              else hiddenSet.delete(f.uid);
              void update(hidden, (current) => [...current.filter((u) => u !== f.uid), ...(on ? [f.uid] : [])]);
              if (on) card.close();
              else card.refill(cardContent(f));
            },
          },
        });
      for (const f of floors) card.hover(f.author, () => cardContent(f));

      const rows = keyedHosts<number>("fold"); // by floor index
      const bar = keyedHosts<"bar">("fade");
      const hotLines = keyedHosts<number>("fold"); // by hot reply pid, inside NGA's bubble
      const render = () => {
        if (id !== run) return; // a watcher or fetch can still call back after the run ended
        const rowItems: HostItem<number>[] = [];
        for (const f of floors) {
          if (s.display === "hover" || hiddenSet.has(f.uid)) continue;
          const c = users[f.uid]?.card;
          if (c === undefined) continue;
          const content = renderTags(c ? floorTags(c, s) : { tags: [], more: false }, cardStatus(c ?? undefined, s.showMid));
          rowItems.push([f.i, content, (host) => {
            host.dataset.row = "";
            // After NGA's 级别/威望 fields, as one more of them; the level bar stays with the fields it belongs to.
            const fields = f.author.closest(".posterinfo")?.querySelector(".stat nobr")?.parentElement?.parentElement;
            if (fields) fields.insertBefore(host, fields.querySelector(":scope > .clear"));
            else f.nameLine.after(host);
            card.hover(host, () => cardContent(f));
          }]);
        }
        rows.render(rowItems);
        const barItems: HostItem<"bar">[] = [];
        if (s.showBar && uids.every((uid) => users[uid])) {
          // Replies only: the opening post is not a reply.
          const floorsByUid = new Map<number, number>();
          for (const f of floors) if (f.lou !== 0) floorsByUid.set(f.uid, (floorsByUid.get(f.uid) ?? 0) + 1);
          const people = [...floorsByUid].map(([uid, n]) => ({ card: hiddenSet.has(uid) ? null : users[uid]!.card, floors: n }));
          const content = renderBar({ count: headcount(people, anonymousReplies, s), anonymous: anonymousReplies });
          barItems.push(["bar", content, (host) => document.getElementById("m_posts_c")?.prepend(host)]);
        }
        bar.render(barItems);
        hotButton?.render(s.showBar, hotOpen, hotOpen ? hotStatus() : null);
        const hotItems: HostItem<number>[] = [];
        if (s.showBar && hotButton && hotOpen && hot) {
          for (const r of hot.hot) {
            const bubble = document.getElementById(`postcommentcontentandsubject__${r.pid}`);
            const line = hotLine(r, hot.title_has_claim);
            if (bubble && line) hotItems.push([r.pid, renderHotLine(line), (host) => bubble.append(host)]);
          }
        }
        hotLines.render(hotItems);
      };
      const hotStatus = () =>
        hot === undefined ? "现在是大搜查时间…" : hot === null ? OFFLINE : hot.hot.some((r) => r.seen) ? null : "皮城女警还在看这几条热评，过会儿再来。";
      let hotLoading: Promise<void> | undefined;
      // Hot replies a reader opened stay open on this thread's first page, but are only fetched while the switch is available.
      const fetchOpenHot = () => {
        if (s.showBar && hotOpen && hot === undefined && hotButton) void loadHot();
      };
      render();
      fetchOpenHot();
      void pending?.then((found) => {
        Object.assign(users, found);
        render();
      });

      async function toggleHot(): Promise<void> {
        hotOpen = !hotOpen;
        hotTid = hotOpen ? page.tid : null;
        render();
        // Reopening asks again while some are still being classified, as the pending status tells the reader to come
        // back.
        if (hotOpen && (!hot || hot.hot.some((r) => !r.classified))) await loadHot();
      }
      function loadHot(): Promise<void> {
        hotLoading ??= send({ type: "thread", tid: page.tid, pids: hotPids })
          .then((x) => {
            hot = x;
            render();
          })
          .finally(() => (hotLoading = undefined));
        return hotLoading;
      }

      const unwatch = [
        settings.watch((v) => {
          s = v;
          render();
          fetchOpenHot();
        }),
        notes.watch((v) => {
          myNotes = v;
        }),
        hidden.watch((v) => {
          hiddenSet = new Set(v);
          render();
        }),
      ];
      stop = () => {
        unwatch.forEach((u) => u());
        card.remove();
        rows.clear();
        bar.clear();
        hotButton?.remove();
        hotLines.clear();
      };
    }
  },
});
