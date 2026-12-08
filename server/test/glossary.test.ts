import { describe, expect, it } from "vitest";
import { Glossary, loadGlossaryData } from "../src/glossary.ts";
import { GLOSSARY } from "./fixtures.ts";

const g = new Glossary(GLOSSARY);
const keys = (text: string) => g.find(text).map((h) => h.form.entity ?? h.form.term);

describe("alias matching", () => {
  it("matches spaced and joined Latin IDs, case-insensitively", () => {
    expect(keys("The Shy 今天状态不错")).toEqual(["p:theshy"]);
    expect(keys("theshy今天状态不错")).toEqual(["p:theshy"]);
  });

  it("keeps word boundaries for Latin forms", () => {
    expect(keys("去 weibo 看看")).toEqual([]);
    expect(keys("upon a time")).toEqual([]);
    expect(keys("on喊的")).toEqual(["p:on"]);
  });

  it("lets a longer form claim its span", () => {
    expect(g.findRaw("bigwei").map((h) => h.form.form)).toEqual(["bigwei"]);
    expect(g.findRaw("bigwei 和 wei").map((h) => h.form.form)).toEqual(["bigwei", "wei"]);
  });

  it("counts a needs_context form only when its entity is named another way", () => {
    expect(keys("太守又来了")).toEqual([]);
    expect(keys("太守又来了，左手你说话")).toEqual(["p:knight", "p:knight"]);
    // Context-only forms that need context are never confirmed.
    expect(keys("又在宫斗")).toEqual([]);
    expect(keys("hz 又来了")).toEqual(["hz"]);
  });
});

describe("candidates", () => {
  it("puts the reply's own mentions first, then the title's, then the quote's, at most 4, never a context-only term", () => {
    const c = g.candidates("BLG 和 TES 谁强", "我看 Wei 更强", "Knight 才是关键，ON 也不错");
    expect(c.map((x) => x.key)).toEqual(["p:wei", "t:blg", "t:tes", "p:knight"]);
    expect(c[0]).toEqual({ key: "p:wei", name: "Wei" });
    expect(g.candidates("今天比赛", "太守 hz", null)).toEqual([]);
  });

  it("keeps the title's entities when the reply alone names 4", () => {
    const c = g.candidates("Knight 状态如何", "Wei BLG TES ON 都不行", null);
    expect(c.map((x) => x.key)).toEqual(["p:wei", "t:blg", "t:tes", "p:knight"]);
  });
});

describe("glossaryFor", () => {
  it("returns hit terms with glosses, deduplicated, without unconfirmed forms", () => {
    expect(g.glossaryFor("BLG 赢了", "blg 牛 [s:ac:偷笑] 宫斗", null)).toEqual([
      { 词: "BLG", 含义: "测试战队甲" },
      { 词: "[s:ac:偷笑]", 含义: "表情" },
    ]);
  });
});

describe("the real glossary", () => {
  const real = new Glossary(loadGlossaryData());

  it("loads and resolves a spaced player ID", () => {
    expect(real.candidates("", "the shy 这波", null).map((c) => c.key)).toContain("p:theshy");
  });

  it("keeps each written form's tone when forms of one term appear together", () => {
    const tones = real.glossaryFor("", "左手 胎手", null).map((e) => [e.词, e.含义.match(/称呼：(..)/)?.[1]]);
    expect(tones).toEqual([["左手", "中性"], ["胎手", "侮辱"]]);
  });

  it("explains 「处」 after a whole name or one character of it as an insult, and leaves everyday words with 处 alone", () => {
    expect(real.glossaryFor("", "左手处", null).map((e) => e.词)).toEqual(["左手", "左手处"]);
    expect(real.glossaryFor("", "专注逮捕盗处，虎处和尿处", null).map((e) => e.词)).toEqual(["盗处", "虎处", "尿处"]);
    expect(real.glossaryFor("", "情绪无处宣泄，被公开处刑，赛后处理", null)).toEqual([]);
  });

  it("maps a renamed team to its successor", () => {
    expect([real.teamOf("t:sn"), real.teamOf("t:wbg"), real.teamOf("p:wei")]).toEqual(["t:wbg", "t:wbg", "p:wei"]);
  });
});
