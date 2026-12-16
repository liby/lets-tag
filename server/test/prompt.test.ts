import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AnswerError } from "../src/answers.ts";
import { Glossary } from "../src/glossary.ts";
import { HOT_PROMPT_VER, parseHot, parseReplies, parseTitle, PROMPT_VER, render } from "../src/prompt.ts";
import { hotSlice, replySlice, titleSlice, type FloorRow, type ThreadHead } from "../src/slice.ts";
import { GLOSSARY, stance } from "./fixtures.ts";

const g = new Glossary(GLOSSARY);
const HEAD: ThreadHead = { tid: 1, fid: 479, subject: "BLG 这把稳了", subjectHash: "s", opExcerpt: "楼主的测试摘要", opUids: [1] };
const row = (pid: number, uid: number, lou: number, ownText: string, extra: Partial<FloorRow> = {}): FloorRow => ({
  pid, contentHash: `c${pid}`, uid, lou, postdate: 1000 + lou, ownText, quotedText: null, quotedPid: null, quotedUids: [], images: [], quotedImages: [], ...extra,
});
const ROWS = [
  row(101, 9001, 1, "TES 不行"),
  row(102, 9002, 2, "随便聊聊"),
  row(103, 9003, 3, "无关的话"),
  row(104, 9004, 4, "前一楼"),
  row(105, 9001, 5, "Wei 太强了，你看：\n[图片]", { quotedText: "TES 不行", quotedPid: 101, images: ["mon_1/a.jpg"] }),
];
const slice = replySlice(g, HEAD, ROWS, [ROWS[4]!]);
const target = slice.floors.find((f) => f.target)!;

/** A full answer for the target floor, as a classifier following the schema returns it. */
const answer = (extra: Record<string, unknown> = {}) => ({
  floor: target.ref,
  stances: target.target!.candidates.map((_, i) => ({ c: `c${i}`, support: 0.8, oppose: 0.1, neutral: 0.1, not_about: 0, strong: i / 10 })),
  purpose: { argue: 0.6, cheer: 0.3, attack: 0, troll: 0.1, mediate: 0, info: 0, offtopic: 0 },
  sarcasm: 0.1,
  insult: 0.1,
  self_declared: 0.05,
  images_seen: true,
  why: "依据",
  ...extra,
});

describe("replySlice", () => {
  it("shows the target with what it quotes, the floors before it and its author's other floors, under aliases", () => {
    expect(slice.floors.map((f) => [f.ref, f.author, f.lou, !!f.target])).toEqual([
      ["F1", "A", 1, false],
      ["F2", "B", 3, false],
      ["F3", "C", 4, false],
      ["F4", "A", 5, true],
    ]);
    expect(target.quote).toEqual({ ref: "F1", uids: [], text: "TES 不行", images: [] });
    expect(target.target!.candidates.map((c) => c.key)).toEqual(["p:wei", "t:blg", "t:tes"]);
    const user = render(slice, null).user;
    for (const id of ["9001", "101", "105"]) expect(user).not.toContain(id);
  });
});

describe("render", () => {
  it("numbers attached pictures and asks only the target floor", () => {
    expect(render(slice, null).user).toContain("[图片]");
    expect(render(slice, ["mon_1/a.jpg"]).user).toContain("[图片1]");
    const items = (render(slice, null).schema as { properties: { targets: { items: { properties: { floor: { enum: string[] } } } } } }).properties.targets.items;
    expect(items.properties.floor.enum).toEqual(["F4"]);
  });

  it("versions reply requests separately from hot replies and their titles", () => {
    const digest = (requests: unknown[]) => createHash("sha256").update(JSON.stringify(requests)).digest("hex").slice(0, 16);
    const replies: Record<string, string> = { s4: "303d9720344d70ed", s5: "2321d7e718c36747" };
    const threads: Record<string, string> = { s4: "891e2e36c87d846d" };
    const hot = hotSlice(g, HEAD, [{ pid: 201, contentHash: "h", uid: 9005, text: "Wei 太强了" }]);
    expect(digest([render(slice, null), render(slice, ["mon_1/a.jpg"])])).toBe(replies[PROMPT_VER]);
    expect(digest([render(hot, null), render(titleSlice(g, HEAD), null)])).toBe(threads[HOT_PROMPT_VER]);
  });
});

describe("parseReplies", () => {
  it("stores a target's answers, seen with its pictures only when they were attached and the classifier looked", () => {
    const out = { targets: [answer()] };
    expect(parseReplies(slice, out, null).classified[0]!.imagesSeen).toBe(false);
    expect(parseReplies(slice, out, ["mon_1/a.jpg"]).classified[0]).toMatchObject({ pid: 105, contentHash: "c105", imagesSeen: true, why: "依据" });
    expect(parseReplies(slice, { targets: [answer({ images_seen: false })] }, ["mon_1/a.jpg"]).classified[0]!.imagesSeen).toBe(false);
  });

  it("keys stances by entity and drops answers that were not asked", () => {
    const extra = answer({ toward_op: { agree: 1, disagree: 0, neither: 0 } });
    (extra.stances as object[]).push({ c: "c9", support: 1, oppose: 0, neutral: 0, not_about: 0, strong: 1 });
    const { answers } = parseReplies(slice, { targets: [extra] }, null).classified[0]!;
    expect(Object.keys(answers).sort()).toEqual(["insult", "purpose", "sarcasm", "selfDeclared", "stances", "strong"]);
    const given = { support: 0.8, oppose: 0.1, neutral: 0.1, not_about: 0 };
    expect(answers.stances).toEqual({ "p:wei": given, "t:blg": given, "t:tes": given });
    expect(answers.strong).toEqual({ "p:wei": 0, "t:blg": 0.1, "t:tes": 0.2 });
  });

  it("leaves an unanswered or out-of-shape floor pending, and refuses output that is not an answer at all", () => {
    expect(parseReplies(slice, { targets: [] }, null).rejected).toEqual([{ pid: 105, reason: "not answered" }]);
    for (const bad of [{ insult: 1.5 }, { images_seen: undefined }, { why: undefined }, { stances: [null] }, { stances: [] }, { stances: answer().stances.map(({ strong: _, ...s }) => s) }, { purpose: { argue: 1 } }])
      expect(parseReplies(slice, { targets: [answer(bad)] }, null)).toMatchObject({ classified: [], rejected: [{ pid: 105 }] });
    expect(parseReplies(slice, { targets: [null] }, null).rejected).toEqual([{ pid: 105, reason: "not answered" }]);
    expect(() => parseReplies(slice, "答案", null)).toThrow(AnswerError);
    expect(() => parseReplies(slice, {}, null)).toThrow(AnswerError);
  });
});

describe("parseHot and parseTitle", () => {
  it("reads toward_op for hot replies and the title claim, and refuses them out of range", () => {
    const hot = hotSlice(g, HEAD, [{ pid: 201, contentHash: "h", uid: 9005, text: "Wei 太强了" }]);
    const f = hot.floors.find((x) => x.target)!;
    const stances = f.target!.candidates.map((_, i) => ({ c: `c${i}`, ...stance(0.9, 0) }));
    const parsed = parseHot(hot, { targets: [{ floor: f.ref, stances, toward_op: { agree: 0.8, disagree: 0.1, neither: 0.1 } }] });
    expect(parsed.classified[0]).toMatchObject({ pid: 201, imagesSeen: false, answers: { stances: { "p:wei": stance(0.9, 0) }, towardOp: { agree: 0.8 } } });
    expect(parseHot(hot, { targets: [{ floor: f.ref, stances }] }).rejected).toEqual([{ pid: 201, reason: "incomplete or out-of-range toward_op" }]);
    expect(parseTitle({ title_claim: 0.8 })).toBe(0.8);
    expect(() => parseTitle({ title_claim: 2 })).toThrow(AnswerError);
  });
});

describe("targetOf", () => {
  it("gives a new terms hash when only a candidate's description changes", () => {
    const edited = new Glossary({ ...GLOSSARY, entities: { ...GLOSSARY.entities, "p:wei": { name: "Wei", desc: "Wei（改过的说明）" } } });
    expect(replySlice(edited, HEAD, ROWS, [ROWS[4]!]).floors.find((f) => f.target)!.target!.termsHash).not.toBe(target.target!.termsHash);
  });
});
