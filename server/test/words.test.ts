import { EXCERPT_MAX } from "@lets-tag/shared";
import { expect, it } from "vitest";
import { loadGlossaryData } from "../src/glossary.ts";
import { vocabulary } from "../src/words.ts";
import { GLOSSARY } from "./fixtures.ts";

const forms = ["云灯", "星云"].map((form) => ({ form, term: form, entity: "t:tes", needs_context: false, gloss: "" }));
const vocab = vocabulary({ ...GLOSSARY, forms: [...GLOSSARY.forms, ...forms] });

function extractExcerpts(own: string) {
  const words = vocab.extract(own)!;
  return vocab.excerpts(own, new Map(words.map((word, i) => [word.text, i])));
}

it("uses the author's own words and the same glossary priority for extraction and marking", () => {
  const own = "> 左手\n太守 weibo 说实话，你什么冠军，是吧";
  expect(vocab.extract(own)).toEqual([
    { text: "说实话", kind: "lead" }, { text: "你什么冠军", kind: "meme" }, { text: "是吧", kind: "tail" },
  ]);
  expect(vocab.extract("太守 左手")?.map((w) => w.text)).toEqual(["太守", "左手"]);
  expect(vocab.extract("> 中单\n[图片]")).toBeNull();
  const overlap = "星云和星云灯";
  expect(extractExcerpts(overlap)).toEqual([{ text: overlap, marks: [[0, 2, 0], [4, 6, 1]] }]);
  expect(vocab.extract("İBLG")).toEqual([]);
});

it("requires team context for LZ in the published glossary", () => {
  const real = vocabulary(loadGlossaryData());
  expect(real.extract("lz")).toEqual([]);
  expect(real.extract("龙珠 lz")).toContainEqual({ text: "LZ", kind: "name" });
  expect(real.extract("LZ Longzhu")).toContainEqual({ text: "LZ", kind: "name" });
});

it("centres a UTF-16 window on a late hit without splitting emoji at either end", () => {
  const own = "🌱".repeat(EXCERPT_MAX) + "İ THE SHY" + "🌱".repeat(51) + "上单!" + "🌱".repeat(EXCERPT_MAX);
  const e = extractExcerpts(own)[0]!;
  expect(e.text.length).toBeLessThanOrEqual(EXCERPT_MAX);
  expect(e.text).toMatch(/^🌱+İ THE SHY🌱+上单!🌱+$/u);
  expect(e.marks.map(([i, j, word]) => [e.text.slice(i, j), word])).toEqual([["THE SHY", 0], ["上单", 1]]);
});

it("moves a hit straddling the first window's edge intact into the next excerpt", () => {
  const first = "上单" + "甲".repeat(EXCERPT_MAX - 3);
  const own = first + "下路";
  expect(extractExcerpts(own)).toEqual([
    { text: first, marks: [[0, 2, 0]] },
    { text: "下路", marks: [[0, 2, 1]] },
  ]);
});

it("marks all three occurrences once across two non-overlapping excerpts", () => {
  const first = "打野" + "乙".repeat(EXCERPT_MAX - 4) + "打野";
  const own = first + "丙打野";
  expect(extractExcerpts(own)).toEqual([
    { text: first, marks: [[0, 2, 0], [EXCERPT_MAX - 2, EXCERPT_MAX, 0]] },
    { text: "丙打野", marks: [[1, 3, 0]] },
  ]);
});
