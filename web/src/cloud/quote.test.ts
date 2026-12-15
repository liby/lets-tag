import { expect, it } from "vitest";
import { groupWords } from "./groups.ts";
import { formatDate } from "../ui.ts";
import { clip } from "./quote.ts";
import type { WordKind } from "./types.ts";

it("clips around the first mark at clause ends without splitting emoji or Latin words", () => {
  const text = "前面说了很多很多很多很多的话，然后纸鸢这个版本确实强。后面还有很多很多很多很多很多很多很多。";
  const at = text.indexOf("纸鸢");
  expect(text.slice(...clip(text, [[at, at + 2, 0]], 20))).toBe("然后纸鸢这个版本确实强。");
  const emoji = "🌱".repeat(30) + "纸鸢" + "🌱".repeat(30);
  const [a, b] = clip(emoji, [[60, 62, 0]], 24);
  expect(emoji.slice(a, b)).toMatch(/^(🌱)*纸鸢(🌱)*$/u);
  const latin = "abcdefghij ".repeat(5) + "纸鸢" + " klmnopqrst".repeat(5);
  expect(latin.slice(...clip(latin, [[55, 57, 0]], 20))).toBe("abcdefghij 纸鸢 klmnopqrst");
  const spaced = [..."paperkitesflying"].join(" ");
  const long = "甲".repeat(20) + spaced + "乙".repeat(40);
  expect(long.slice(...clip(long, [[20, 20 + spaced.length, 0]], 39))).toContain(spaced);
});

it("writes this year's dates without the year", () => {
  const now = new Date(2026, 11, 14);
  expect(formatDate(new Date(2026, 2, 5).getTime() / 1000, now)).toBe("3 月 5 日");
  expect(formatDate(new Date(2025, 11, 30).getTime() / 1000, now)).toBe("2025 年 12 月 30 日");
});

const word = (text: string, kind: WordKind, replies: number) => ({ text, kind, n: replies, posts: [...Array(replies).keys()] });

it("splits frequent and one-off words when frequent words fill a cloud, and lists patterns beside them", () => {
  const many = [word("北岸队", "name", 4), word("上单", "game", 3), word("说实话", "lead", 3), word("绷不住", "meme", 2), word("打野", "game", 2), word("是吧", "tail", 1), word("中单", "game", 1)];
  expect(groupWords(many).map((g) => [g.name, g.words.map((i) => many[i]!.text)])).toEqual([
    ["张口就来", ["北岸队", "上单", "说实话", "绷不住", "打野"]],
    ["一笔带过", ["是吧", "中单"]],
    ["招牌语录", ["说实话"]],
  ]);
  const few = many.slice(0, 3).concat(many.slice(5));
  expect(groupWords(few).map((g) => g.name)).toEqual(["发言词云", "招牌语录"]);
  const tie = [word("北岸队", "name", 2), word("绷不住", "meme", 2), word("上单", "game", 1), word("打野", "game", 1)];
  expect(groupWords(tie)[0]!.words).toEqual([1, 0, 2, 3]);
  expect(groupWords([word("说实话", "lead", 2)]).map((g) => g.name)).toEqual(["发言词云"]);
});
