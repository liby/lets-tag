import type { UserCard } from "@lets-tag/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderCard } from "./card.ts";
import type { Haunts } from "./haunts.ts";

const cardText = (haunts: Haunts, card?: UserCard) =>
  renderCard({
    uid: 1,
    name: "a",
    card,
    meta: { rule_ver: null, generated_at: null, synced: true },
    showMid: false,
    note: "",
    hidden: false,
    haunts,
    actions: { saveNote() {}, feedback: async () => true, optout: async () => true, setHidden() {}, haunts: async () => haunts },
  }).textContent;
const at = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).getTime() / 1000;

describe("renderCard", () => {
  afterEach(() => vi.useRealTimers());

  it("shows the missing record status on the card", () => {
    expect(cardText({ replies: 0, since: null, boards: [] })).toContain("查无此人");
  });

  it("shows a style without a conflicting missing-label status", () => {
    const text = cardText({ replies: 0, since: null, boards: [] }, {
      labels: [], style: "neutral", declared: [], activity: { replies: 30 },
    });
    expect(text).toContain("端水大师");
    expect(text).not.toContain("扑朔迷离");
  });

  it("dates the oldest haunts reply with its year only when that is not this year", () => {
    vi.useFakeTimers({ now: at(2027, 1, 5) * 1000 });
    const haunts = (since: number): Haunts => ({ replies: 3, since, boards: [{ name: "网事杂谈", n: 3 }] });
    expect(cardText(haunts(at(2027, 1, 2)))).toContain("网事杂谈 3（最近 3 条回复，最早一条在 1 月 2 日）");
    expect(cardText(haunts(at(2026, 12, 20)))).toContain("网事杂谈 3（最近 3 条回复，最早一条在 2026 年 12 月 20 日）");
  });
});
