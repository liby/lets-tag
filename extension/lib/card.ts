import { cardStatus, DISPUTE_INSTALLS, labelText, OPTOUT_DAYS, relatedPosts, STYLE_TEXT, visibleLabels, type FeedbackRequest, type UserCard } from "@lets-tag/shared";
import { LOOKUP_CACHE_MS } from "./config.ts";
import type { Haunts } from "./haunts.ts";
import type { LookupUser } from "./messages.ts";
import { h, motion, OFFLINE, shadowHost, type Child } from "./ui.ts";

const CACHE_MINUTES = LOOKUP_CACHE_MS / 60_000;
const HOVER_MS = 300;
const LEAVE_MS = 250;

interface HoverCard {
  /** Resting the pointer on `el` opens the card under it with what `content` builds at that moment. */
  hover(el: Element, content: () => HTMLElement): void;
  /** Replaces what the open card shows, fading the new content in. */
  refill(content: HTMLElement): void;
  close(): void;
  remove(): void;
}

/** The floating card: one element per page run, opened and closed in place, so it can ease in and out. */
export function hoverCard(): HoverCard {
  const { host, root } = shadowHost("div");
  host.style.cssText = "position:absolute;top:0;left:0;z-index:2147483000";
  const card = h("div", { class: "card" });
  root.append(card);
  document.body.append(host);
  // Floors outlive the run that hooks them: an NGA page switched off and on again gets a new card and new hooks.
  const hooks = new AbortController();
  const { signal } = hooks;
  let hideTimer: ReturnType<typeof setTimeout> | undefined;
  let showTimer: ReturnType<typeof setTimeout> | undefined;
  // False once an action closed the card: its content is stale until the next hover builds it again.
  let reopenable = false;
  const fadeOut = () => card.removeAttribute("data-open");
  const scheduleHide = () => {
    clearTimeout(showTimer);
    hideTimer = setTimeout(fadeOut, LEAVE_MS);
  };
  // The card only takes the pointer while it is open or still fading out; catching it mid-fade keeps it open.
  host.addEventListener("mouseenter", () => {
    clearTimeout(hideTimer);
    if (reopenable) card.setAttribute("data-open", "");
  });
  host.addEventListener("mouseleave", scheduleHide);
  return {
    hover(el, content) {
      el.addEventListener("mouseenter", () => {
        clearTimeout(hideTimer);
        clearTimeout(showTimer);
        showTimer = setTimeout(() => {
          card.replaceChildren(content());
          const r = el.getBoundingClientRect();
          host.style.top = `${r.bottom + window.scrollY + 4}px`;
          host.style.left = `${Math.max(4, r.left + window.scrollX)}px`;
          card.setAttribute("data-open", "");
          reopenable = true;
        }, HOVER_MS);
      }, { signal });
      el.addEventListener("mouseleave", scheduleHide, { signal });
    },
    refill: (content) => card.replaceChildren(motion("fade", true, content)),
    close: () => {
      reopenable = false;
      fadeOut();
    },
    remove: () => {
      hooks.abort();
      clearTimeout(showTimer);
      clearTimeout(hideTimer);
      host.remove();
    },
  };
}

const postAnchor = (pid: number, text: string) => h("a", { href: `/read.php?pid=${pid}`, target: "_blank", rel: "noopener" }, text);
const TIER_TEXT = { 2: "实锤", 1: "疑似" } as const;
const HAUNTS_SHOWN = 4;
const hauntsText = (x: Haunts): string => {
  if ("error" in x) return x.error;
  if (x.replies === 0) return "最近没有回复";
  const shown = x.boards.slice(0, HAUNTS_SHOWN).map((b) => `${b.name} ${b.n}`);
  const rest = x.boards.slice(HAUNTS_SHOWN).reduce((t, b) => t + b.n, 0);
  let since = "";
  if (x.since) {
    const date = new Date(x.since * 1000);
    const year = date.getFullYear() === new Date().getFullYear() ? "" : `${date.getFullYear()} 年 `;
    since = `，最早一条在 ${year}${date.getMonth() + 1} 月 ${date.getDate()} 日`;
  }
  return `${[...shown, ...(rest ? [`其他 ${rest}`] : [])].join("、")}（最近 ${x.replies} 条回复${since}）`;
};

interface CardActions {
  saveNote(text: string): void;
  feedback(req: FeedbackRequest): Promise<boolean>;
  optout(): Promise<boolean>;
  setHidden(hidden: boolean): void;
  haunts(): Promise<Haunts>;
}

/** What the card shows for one person. */
export function renderCard(opts: {
  uid: number;
  name: string;
  user: LookupUser | undefined | Promise<LookupUser | undefined>;
  showMid: boolean;
  note: string;
  hidden: boolean;
  /** This user's haunts if already looked up on this tab. */
  haunts: Haunts | undefined;
  actions: CardActions;
}): HTMLElement {
  const { uid, name, user, showMid, note, hidden, actions } = opts;
  const title = h("h4", {}, `${name} 的成分`);
  const el = h("div", {}, title);
  const whenReady = (show: (result: LookupUser | undefined) => void) => {
    if (user instanceof Promise) void user.then(show);
    else show(user);
  };
  whenReady((result) => {
    if (result?.former.length) title.after(h("div", {}, `曾用名：${result.former.join("、")}`));
  });
  const form = h("div", {});
  const hideMine = h("button", { class: "link", onclick: () => form.replaceChildren(optoutForm(actions, form)) }, "隐藏我的成分");

  if (hidden) {
    el.append(h("div", {}, "TA 的成分已隐藏。"), links(h("button", { class: "link", onclick: () => actions.setHidden(false) }, "恢复显示"), hideMine), form);
    return el;
  }

  // One label column for every section, so the card reads as a form rather than loose lines.
  const grid = h("div", { class: "grid" });
  const row = (parent: ParentNode, k: string, ...v: Child[]) => parent.append(h("span", { class: "k" }, k), h("div", {}, ...v));
  const numberedLinks = (pids: number[]) => pids.flatMap((pid, i) => [i ? " / " : " ", postAnchor(pid, String(i + 1))]);
  let card: UserCard | null | undefined;
  let history = opts.haunts;
  const showHaunts = (x: Haunts) => {
    const posts = card && !("error" in x) && x.recent?.length ? h("div", {}, "红叉区近帖 ", ...numberedLinks(x.recent)) : null;
    return h("div", {}, hauntsText(x), posts);
  };
  const haunts = h("div", {});
  const ask = h("button", { class: "link" }, "神谕透镜");
  ask.addEventListener("click", async () => {
    ask.disabled = true;
    ask.textContent = "查询中…";
    history = await actions.haunts();
    haunts.replaceChildren(motion("fade", true, showHaunts(history)));
  });
  haunts.append(history ? showHaunts(history) : ask);
  row(grid, "近期出没", haunts);
  const area = h("textarea", { rows: "1", "aria-label": "小本本", placeholder: "给老熟人记一笔，仅自己可见。" });
  area.value = note;
  area.addEventListener("change", () => actions.saveNote(area.value.trim()));
  row(grid, "小本本", area);
  const hide = h("button", { class: "link", onclick: () => actions.setHidden(true) }, "不看 TA 的成分");
  const controls = links(hide, hideMine);
  el.append(grid, controls, form);

  // A reader may already be editing a note or confirming an opt-out when the lookup finishes.
  whenReady((result) => {
    card = result?.card;
    const details = document.createDocumentFragment();
    const labels = card ? visibleLabels(card, showMid) : [];
    if (labels.length) {
      row(
        details,
        "成分",
        ...labels.map((l) =>
          h("div", {}, h("b", {}, labelText(l.name, l.dir)), " ", h("span", { class: "n" }, TIER_TEXT[l.tier], "，证据"), ...numberedLinks(l.evidence)),
        ),
      );
    } else if (!card?.style) {
      row(details, "成分", card === undefined ? OFFLINE : cardStatus(card ?? undefined, showMid));
    }
    if (card?.declared.length) {
      // Only the floors: what someone declared is theirs to read in their own words.
      row(details, "自报家门", "发言", ...numberedLinks(card.declared));
    }
    const related = card ? relatedPosts(card, labels) : [];
    if (related.length) row(details, "相关发言", ...numberedLinks(related));
    if (card?.style) row(details, "说话风格", STYLE_TEXT[card.style]);
    grid.prepend(details);
    if (card && history) haunts.replaceChildren(showHaunts(history));

    const shown = [...labels.map((l) => labelText(l.name, l.dir)), ...(card?.style ? [STYLE_TEXT[card.style]] : [])];
    if (shown.length) {
      const feedback = h("button", { class: "link", onclick: () => form.replaceChildren(feedbackForm(uid, shown, actions, form)) }, "查错了");
      controls.prepend(feedback, separator());
    }
    // The shared table only holds replies someone with the extension has viewed on the LoL boards, not the account's history.
    if (card?.activity.replies) {
      const { replies, classified } = card.activity;
      const detail = classified === undefined ? "" : `，已分类 ${classified} 条`;
      el.append(h("div", { class: "foot" }, `TA 近一年在红叉区的回复，皮城女警收录 ${replies} 条${detail}`));
    }
  });
  return el;
}

const separator = () => h("span", { class: "sep" }, "·");
const links = (...buttons: HTMLElement[]) =>
  h("div", { class: "btns" }, ...buttons.flatMap((b, i) => (i ? [separator(), b] : [b])));

/** A form folds open below the card's links; what it answers fades in in its place. */
const answer = (slot: HTMLElement, text: string) => slot.replaceChildren(motion("fade", true, h("div", {}, text)));

const REASONS: [FeedbackRequest["reason"], string][] = [
  ["stance_wrong", "立场判反了，比如没看出反讽"],
  ["outdated", "发言太久远，立场已经变了"],
  ["term_wrong", "认错了黑称，或理解错了词义"],
];

/** `shown`: the card's tag texts; the server keys feedback by them. */
function feedbackForm(uid: number, shown: string[], actions: CardActions, slot: HTMLElement): HTMLElement {
  const name = `fb-${uid}`;
  const labelSel = h("select", {});
  for (const text of shown) labelSel.append(h("option", {}, text));
  const radios = REASONS.map(([value, text], i) =>
    h("label", {}, h("input", { type: "radio", name, value, ...(i === 0 ? { checked: "" } : {}) }), ` ${text}`),
  );
  const submit = h("button", {}, "提交");
  submit.addEventListener("click", async () => {
    const reason = (radios.map((r) => r.querySelector("input")!).find((i) => i.checked)?.value ?? "stance_wrong") as FeedbackRequest["reason"];
    submit.disabled = true;
    const ok = await actions.feedback({ uid, label: labelSel.value, reason });
    answer(slot, ok ? `已提交。累计 ${DISPUTE_INSTALLS} 份独立反馈后，下次生成成分表时会暂时隐藏这个标签。浏览器最多再缓存 ${CACHE_MINUTES} 分钟。` : OFFLINE);
  });
  return motion("fold", true, h("div", { class: "sec" }, h("div", {}, "哪个标签不准？ ", labelSel), ...radios, h("div", { class: "btns" }, submit)));
}

function optoutForm(actions: CardActions, slot: HTMLElement): HTMLElement {
  const submit = h("button", {}, `确认隐藏 ${OPTOUT_DAYS} 天`);
  submit.addEventListener("click", async () => {
    submit.disabled = true;
    const ok = await actions.optout();
    answer(slot, ok ? `服务器已隐藏你的成分、现用名和曾用名，${OPTOUT_DAYS} 天后恢复显示。期间不再判断你的立场。旧结果最多缓存 ${CACHE_MINUTES} 分钟，过期后请刷新已打开的帖子。` : OFFLINE);
  });
  return motion(
    "fold",
    true,
    h("div", { class: "sec" }, h("div", {}, `这是你的账号吗？冒名申请也会立即隐藏对方的成分、现用名和曾用名 ${OPTOUT_DAYS} 天，不会删除这些信息。浏览器最多缓存 ${CACHE_MINUTES} 分钟。`), h("div", { class: "btns" }, submit)),
  );
}
