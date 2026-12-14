import type { UserCard } from "@lets-tag/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderCard } from "./card.ts";
import type { Haunts } from "./haunts.ts";

const profile = (history: Haunts, card?: UserCard | null, ask?: () => Promise<Haunts>, showMid = false) =>
  renderCard({
    uid: 1,
    name: "a",
    user: card === undefined ? undefined : { card, former: [] },
    showMid,
    note: "",
    hidden: false,
    haunts: ask ? undefined : history,
    actions: { saveNote() {}, feedback: async () => true, optout: async () => true, setHidden() {}, haunts: ask ?? (async () => history) },
  });
const cardText = (haunts: Haunts, card?: UserCard) => profile(haunts, card).textContent;
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime() / 1000;

describe("renderCard", () => {
  afterEach(() => vi.useRealTimers());

  it("distinguishes an unavailable lookup from a missing record", () => {
    const history = { replies: 0, since: null, boards: [] };
    expect(profile(history, null).textContent).toContain("查无此人");
    expect(profile(history).textContent).toContain("皮城女警掉线了");
  });

  it("separates shared remarks from local history fetched only on demand", async () => {
    const history = { replies: 2, since: null, boards: [{ name: "联盟赛事", n: 2 }], recent: [72, 71] };
    const ask = vi.fn(async () => history);
    const c = { labels: [], style: null, declared: [], related: [52], activity: { replies: 8, classified: 1 } };
    const el = profile(history, c, ask);
    expect(el.textContent).toContain("相关发言");
    expect(el.textContent).toContain("收录 8 条，已分类 1 条");
    expect(ask).not.toHaveBeenCalled();
    const links = (box: HTMLElement) => [...box.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    expect(links(el)).toEqual(["/read.php?pid=52"]);
    el.querySelector("button")!.click();
    await vi.waitFor(() => expect(links(el)).toEqual(["/read.php?pid=52", "/read.php?pid=72", "/read.php?pid=71"]));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(links(profile(history, c))).toEqual(links(el));
    expect(links(profile(history))).toEqual([]);
  });

  it("keeps a lone reply readable without naming a hidden tentative side or exposing a disputed one", () => {
    const label: UserCard["labels"][number] = { name: "TES", dir: -1, tier: 1, n: 1, evidence: [43] };
    const c: UserCard = {
      labels: [label, { ...label, name: "BLG", disputed: true, evidence: [44] }],
      style: null, declared: [], activity: { replies: 1 },
    };
    const history = { replies: 0, since: null, boards: [] };
    expect(profile(history, c, undefined, true).textContent).toContain("TES 黑 疑似，证据 1");
    const el = profile(history, c);
    expect(el.textContent).toContain("有迹可循");
    expect(el.textContent).not.toContain("TES");
    expect([...el.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/read.php?pid=43"]);
    expect(cardText(history, { ...c, declared: [43] })).not.toContain("相关发言");
  });

  it("shows a style without a conflicting status and keeps any related replies", () => {
    const history = { replies: 0, since: null, boards: [] };
    const card: UserCard = { labels: [], style: "neutral", declared: [], activity: { replies: 30 } };
    const text = cardText(history, card);
    expect(text).toContain("端水大师");
    expect(text).not.toContain("扑朔迷离");
    const linked = cardText(history, { ...card, related: [64] });
    expect(linked).toContain("相关发言 1");
    expect(linked).not.toContain("有迹可循");
  });

  it("lets readers dispute a card-only label and keeps the other links when it is shown", () => {
    const history = { replies: 0, since: null, boards: [] };
    const card: UserCard = {
      labels: [], style: null, declared: [], related: [64, 53], activity: { replies: 2 },
      cardOnly: [{ name: "Wei", dir: -1, tier: 1, n: 1, evidence: [53] }],
    };
    const shown = profile(history, card, undefined, true);
    expect(shown.textContent).toContain("Wei 黑 疑似，证据 1");
    expect([...shown.querySelectorAll("a")].map((a) => a.getAttribute("href"))).toEqual(["/read.php?pid=53", "/read.php?pid=64"]);
    expect(shown.textContent).toContain("查错了");
    const hidden = cardText(history, card);
    expect(hidden).not.toContain("Wei");
    expect(hidden).toContain("相关发言 1 / 2");
  });

  it("dates the oldest haunts reply with its year only when that is not this year", () => {
    vi.useFakeTimers({ now: at(2027, 1, 5) * 1000 });
    const haunts = (since: number): Haunts => ({ replies: 3, since, boards: [{ name: "网事杂谈", n: 3 }] });
    expect(cardText(haunts(at(2027, 1, 2)))).toContain("网事杂谈 3（最近 3 条回复，最早一条在 1 月 2 日）");
    expect(cardText(haunts(at(2026, 12, 20)))).toContain("网事杂谈 3（最近 3 条回复，最早一条在 2026 年 12 月 20 日）");
  });
});
