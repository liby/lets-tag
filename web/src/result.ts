import { cardStatus, labelText, relatedPosts, STYLE_TEXT, visibleLabels, type UsersResponse } from "@lets-tag/shared";
import type { CloudView } from "./cloud/cloud.ts";
import { info } from "./info.ts";
import type { Row } from "./share-image.ts";
import { resultTabs, type Section } from "./tabs.ts";
import { button, el, formatDate, link, postUrl } from "./ui.ts";

const postHelp = "点编号看原帖，有些要登录 NGA 才能看。";

export interface Person {
  uid: number;
  confirmed?: string;
  pasted?: string;
}

function postLinks(pids: number[], title: string) {
  return pids.map((pid, index) => {
    const anchor = link(String(index + 1), postUrl(pid));
    anchor.setAttribute("aria-label", title + " " + (index + 1));
    return anchor;
  });
}

function generated(seconds: number) {
  const time = new Date(seconds * 1000).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" });
  return formatDate(seconds) + " " + time;
}

let shareLoad: Promise<typeof import("./share.ts") | null> | undefined;
export function loadShare() {
  return shareLoad ??= import("./share.ts").catch(() => {
    shareLoad = undefined;
    return null;
  });
}

function shareControls(uid: number, name: string, unverified: boolean, rows: Row[], view: Promise<CloudView | null>) {
  let preview: (() => void) | undefined;
  const error = el("output", "notice");
  const open = button("分享", async () => {
    if (preview) return preview();
    if (open.hasAttribute("aria-busy")) return;
    open.setAttribute("aria-busy", "true");
    open.textContent = "稍候";
    const [module, cloud] = await Promise.all([loadShare(), view]);
    open.textContent = "分享";
    open.removeAttribute("aria-busy");
    if (!open.isConnected || !cloud) return;
    if (!module) {
      error.value = " 分享加载失败，请刷新后重试。";
      return;
    }
    error.remove();
    preview = module.shareDialog(open, uid, name, unverified, rows, cloud);
    preview();
  }, "primary");
  open.setAttribute("aria-haspopup", "dialog");
  return el("div", "share", open, error);
}

export function renderResult(target: HTMLElement, person: Person, { users, table }: UsersResponse, view: Promise<CloudView | null>, switcher?: HTMLElement) {
  const { uid, confirmed, pasted } = person;
  const { names, card } = users[uid] ?? {};
  const verified = confirmed || names?.current;
  const name = verified || pasted;
  const display = name && !verified ? name + "（昵称未核验）" : name;
  const title = el("h2", "who");
  const identity = el("div", "identity", title, el("span", "uid", "UID：" + uid));
  target.replaceChildren(identity);
  if (name) {
    const marker = el("span", "marker", name);
    if (names?.former.length) {
      const trigger = el("button", "", marker);
      const note = info(trigger, "former-names");
      note.textContent = "曾用名：" + names.former.join("、");
      title.append(trigger);
      target.append(note);
    } else title.append(marker);
    if (!verified) title.append(el("small", "", "昵称未核验"));
  } else title.textContent = card ? "暂无昵称" : cardStatus(undefined, true)!;

  if (switcher) target.append(switcher);
  if (!card && name) target.append(el("p", "status", cardStatus(undefined, true)!));
  const cloud = el("section", "panel");
  cloud.id = "word-cloud";
  cloud.setAttribute("aria-live", "off");
  let dropCloud: () => void;
  if (card) {
    const labels = visibleLabels(card, true);
    const wordsTab: Section = {
      key: "cloud", title: "词云", panel: cloud,
      help: ["提到它的回复越多，词越大。颜色只看排名，和立场无关。", "服务器首次收到回复后的 30 天内可看摘录，之后只显示日期和原帖链接。"],
    };
    const stamps = el("section", "panel");
    const rows: Row[] = [];
    for (const { name, dir, tier, evidence } of labels) {
      const text = labelText(name, dir);
      const seal = tier === 2 ? "实锤" : "疑似";
      const row = el("div", "stamp", el("b", "", text), el("span", tier === 2 ? "seal" : "seal mid", seal));
      if (evidence.length) row.append(el("div", "floors", "证据：", ...postLinks(evidence, text + "，证据")));
      stamps.append(row);
      rows.push({ text, seal });
    }
    if (!labels.length) {
      const text = cardStatus(card, true)!;
      stamps.append(el("p", "status", text));
      rows.push({ text });
    }
    const { replies, classified } = card.activity;
    const counts = `收录 TA 近一年在红叉区的 ${replies} 条回复` + (classified === undefined ? "" : `，已分类 ${classified} 条`);
    const labelsTab: Section = {
      key: "labels", title: "成分", panel: stamps,
      help: [
        "把握大的标「实锤」，拿不准的标「疑似」。" + postHelp,
        `${counts}。成分表 ${generated(table.generated_at)} 生成 · 规则 ${table.rule_ver}`,
      ],
    };
    const sections = [wordsTab, labelsTab];
    const posts = el("section", "panel persona");
    const help: string[] = [];
    if (card.style) {
      posts.append(el("div", "", "江湖人称", el("span", "seal", STYLE_TEXT[card.style])));
      help.push("「江湖人称」是按说话风格起的外号，仅供娱乐。");
    }
    const related = relatedPosts(card, labels);
    for (const [title, pids, description] of [
      ["自报家门", card.declared, "TA 自己提过的身份或立场。"],
      ["相关发言", related, "TA 表过态、但没用作证据的回复。"],
    ] as const) {
      if (!pids.length) continue;
      posts.append(el("div", "", title, el("div", "floors", ...postLinks(pids, title))));
      help.push(title + "：" + description);
    }
    if (card.declared.length || related.length) help.push(postHelp);
    if (posts.childElementCount) sections.push({ key: "posts", title: "人设", panel: posts, help });

    cloud.append(el("p", "loading", "正在加载词云…"));
    const share = shareControls(uid, name || "暂无昵称", !!name && !verified, rows, view);
    dropCloud = resultTabs(target, sections, share);
  } else {
    target.append(cloud);
    dropCloud = () => cloud.remove();
  }
  return { name: display || "", cloud, dropCloud };
}
