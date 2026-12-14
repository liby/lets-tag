import { describe, expect, it } from "vitest";
import { cardStatus, visibleLabels, type HotReply, type Label, type UserCard } from "@lets-tag/shared";
import { barSides, floorTags, headcount, hotLine } from "./view.ts";

const label = (name: string, dir: 1 | -1, tier: 1 | 2, n = 10, disputed = false): Label => ({ name, dir, tier, n, evidence: [], disputed });
const card = (labels: Label[], extra: Partial<UserCard> = {}): UserCard => ({
  labels, style: null, declared: [], activity: { replies: 20 }, ...extra,
});
const opts = { showMid: false, showStyle: false };

describe("floorTags", () => {
  it("keeps the card's tier and count order even if that leaves all 粉 below the fold", () => {
    const c = card([label("BLG", 1, 1, 20), label("JDG", -1, 2, 1), label("TES", -1, 2, 5), label("T1", -1, 2, 3)]);
    expect(visibleLabels(c, true).map((l) => l.name)).toEqual(["TES", "T1", "JDG", "BLG"]);
    const floor = floorTags(c, { ...opts, showMid: true });
    expect(floor.tags.map((t) => t.text)).toEqual(["TES 黑", "T1 黑", "JDG 黑"]);
    expect(floor.more).toBe(true);
    expect(floorTags(c, opts).more).toBe(false);
  });

  it.each([1, 2] as const)("breaks tier %i ties by side and then name", (tier) => {
    const c = card([label("AL", -1, tier), label("TES", 1, tier), label("JDG", 1, tier)]);
    expect(floorTags(c, { ...opts, showMid: true }).tags.map((t) => t.text)).toEqual(["JDG 粉", "TES 粉", "AL 黑"]);
  });

  it("keeps a single tentative remark on the card and out of floor and page counts", () => {
    const c = card([{ ...label("TES", -1, 1, 1), evidence: [12] }]);
    const settings = { ...opts, showMid: true };
    expect(floorTags(c, settings)).toEqual({ tags: [], more: false });
    expect(cardStatus(c, true)).toBe("有迹可循");
    expect(headcount([{ card: c, floors: 1 }], 0, settings).identified).toBe(0);
  });

  it("does not promote a card-only label after a second reply in the same thread", () => {
    const c = card([], { cardOnly: [label("Wei", 1, 1, 2)], related: [12] });
    expect(floorTags(c, { ...opts, showMid: true }).tags).toEqual([]);
  });

  it("hides mid-confidence and disputed labels unless mid is switched on", () => {
    const c = card([label("BLG", 1, 1), label("TES", -1, 2, 10, true)]);
    expect(floorTags(c, opts).tags).toEqual([]);
    expect(floorTags(c, { ...opts, showMid: true }).tags).toEqual([{ text: "BLG 粉", dir: 1, mid: true }]);
  });


  it("uses a style tag only when there is no stance tag and the setting is on", () => {
    const c = card([], { style: "neutral" });
    expect(floorTags(c, opts).tags).toEqual([]);
    expect(floorTags(c, { ...opts, showStyle: true }).tags[0]!.text).toBe("端水大师");
    expect(floorTags(card([label("BLG", 1, 2)], { style: "troll" }), { ...opts, showStyle: true }).tags.map((t) => t.text)).toEqual(["BLG 粉"]);
  });
});

describe("cardStatus", () => {
  it("points to available posts without counting them as a side", () => {
    for (const c of [card([], { declared: [1], activity: { replies: 1 } }), card([], { related: [2] })]) {
      expect(cardStatus(c, true)).toBe("有迹可循");
      expect(floorTags(c, opts).tags).toEqual([]);
      expect(headcount([{ card: c, floors: 1 }], 0, opts)).toMatchObject({ identified: 0 });
    }
    expect(cardStatus(card([label("BLG", 1, 2)], { declared: [1] }), true)).toBeNull();
  });

  it("explains missing tags by how much was seen", () => {
    expect(cardStatus(undefined, false)).toBe("查无此人");
    expect(cardStatus(card([], { activity: { replies: 2 } }), false)).toBe("初来乍到");
    expect(cardStatus(card([]), false)).toBe("扑朔迷离");
    expect(cardStatus(card([label("BLG", 1, 2)]), false)).toBeNull();
  });
});

describe("hotLine", () => {
  const hot = (r: Partial<HotReply>): HotReply => ({ pid: 1, seen: true, toward_op: null, side: null, image_only: false, classified: true, ...r });
  it("writes the stance toward the OP, only when the title makes a claim, and the side", () => {
    expect(hotLine(hot({ toward_op: "disagree", side: { name: "Wei", dir: 1 } }), true)).toBe("反驳楼主，向着 Wei");
    expect(hotLine(hot({ toward_op: "agree", side: { name: "Wei", dir: -1 } }), true)).toBe("附和楼主，黑 Wei");
    expect(hotLine(hot({ toward_op: "agree", side: { name: "BLG", dir: 1 } }), false)).toBe("向着 BLG");
  });
  it("says why there is no classification, and has no line before quorum", () => {
    expect(hotLine(hot({}), true)).toBe("申请中译中");
    expect(hotLine(hot({ image_only: true }), true)).toBe("纯图，跳过");
    expect(hotLine(hot({ classified: false }), true)).toBe("还在看");
    expect(hotLine(hot({ seen: false, classified: false }), true)).toBeNull();
  });
});

describe("headcount", () => {
  const person = (labels: Label[], floors = 1, extra: Partial<UserCard> = {}) => ({ card: card(labels, extra), floors });
  const crowd = (n: number) => Array.from({ length: n }, () => person([label("BLG", 1, 2)]));

  it("counts each person once per shown label, not just their first", () => {
    const r = headcount([...crowd(9), person([label("BLG", 1, 2), label("TES", -1, 2)]), person([]), { card: undefined, floors: 1 }], 0, opts);
    expect(r).toEqual({ ok: true, rows: [{ name: "BLG", dir: 1, n: 10 }, { name: "TES", dir: -1, n: 1 }], identified: 10, people: 12 });
  });

  it("says the sample is too thin below 10 identified people or when one author holds over 30% of all replies, anonymous ones included", () => {
    expect(headcount(crowd(9), 0, opts)).toMatchObject({ ok: false, identified: 9 });
    expect(headcount([...crowd(10), person([], 5)], 0, opts)).toMatchObject({ ok: false, why: "一个人发了本页超过 30% 的回帖" });
    expect(headcount([...crowd(10), person([], 4)], 0, opts)).toMatchObject({ ok: true });
    expect(headcount([...crowd(9), person([label("BLG", 1, 2)], 5)], 6, opts)).toMatchObject({ ok: true }); // 5 of 20
    expect(headcount([...crowd(9), person([label("BLG", 1, 2)], 5)], 0, opts)).toMatchObject({ ok: false }); // 5 of 14
  });

  it("lists 黑 before 粉 before styles, folding one-person labels only past three on a line that has a larger one", () => {
    const row = (name: string, dir: 1 | -1 | 0, n: number) => ({ name, dir, n });
    const singles = ["Kid", "Wei", "Xun", "Hope"].map((name) => row(name, -1, 1));
    expect(barSides([row("Elk", -1, 3), ...singles])).toEqual([{ dir: -1, shown: [row("Elk", -1, 3)], folded: singles }]);
    expect(barSides([row("BLG", 1, 1), row("Elk", -1, 3), row("Kid", -1, 1), row("端水大师", 0, 2), row("Wei", -1, 1)])).toEqual([
      { dir: -1, shown: [row("Elk", -1, 3), row("Kid", -1, 1), row("Wei", -1, 1)], folded: [] },
      { dir: 1, shown: [row("BLG", 1, 1)], folded: [] },
      { dir: 0, shown: [row("端水大师", 0, 2)], folded: [] },
    ]);
  });
});
