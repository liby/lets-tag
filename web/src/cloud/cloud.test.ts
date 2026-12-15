import { readFileSync } from "node:fs";
import { create } from "fontkitten";
import { beforeAll, beforeEach, expect, it, vi } from "vitest";
import { mountCloud } from "./cloud.ts";
import { demoWords } from "./demo.ts";
import { fakeMeasure } from "./fake-measure.ts";
import type { UserWords } from "@lets-tag/shared";
import type { Mark } from "./types.ts";

const paint = vi.fn();

beforeAll(() => {
  vi.stubGlobal("FontFace", class { async load() { return this; } });
  Object.assign(document, { fonts: new Set() });
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(function () {
    const ctx = { font: "", fillText: paint, measureText: (text: string) => {
      const ink = fakeMeasure(text, ctx.font);
      return { actualBoundingBoxLeft: ink.left, actualBoundingBoxRight: ink.right, actualBoundingBoxAscent: ink.ascent, actualBoundingBoxDescent: ink.descent };
    } };
    return new Proxy(ctx, { get: (t, k) => (k in t ? t[k as keyof typeof t] : () => {}) }) as never;
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const [x, y, w, h] = ["left", "top", "width", "height"].map((k) => parseFloat(this.style.getPropertyValue(k)) || 0) as [number, number, number, number];
    return new DOMRect(x, y, w, h);
  });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(343);
});

let box: HTMLElement;
beforeEach(() => {
  paint.mockClear();
  box = document.createElement("section");
  document.body.replaceChildren(box);
});

const settle = () => new Promise((resolve) => setTimeout(resolve));
const radios = () => [...box.querySelectorAll<HTMLButtonElement>("[role=radio]")];
const word = (text: string) => box.querySelector<HTMLButtonElement>(`[aria-label^="${text}，"]`)!;
const checked = () => box.querySelector("[aria-checked=true]")?.getAttribute("aria-label")?.split("，")[0];
const title = () => box.querySelector(".lt-key b")!.textContent;
const highlighted = () => [...box.querySelectorAll(".lt-quote mark")].map((m) => m.textContent);
const pointer = (el: Element, type: string, pointerType: string) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType }));

function person(posts: [string, ...string[]][], stale: number[] = []): UserWords {
  const byWord = new Map<string, number[]>();
  posts.forEach(([, ...ws], i) => ws.forEach((w) => byWord.set(w, [...(byWord.get(w) ?? []), i])));
  const words: UserWords["words"] = [...byWord].sort((a, b) => b[1].length - a[1].length)
    .map(([text, p]) => ({ text, kind: "game", n: p.length, posts: p }));
  return {
    replies: posts.length,
    words,
    posts: posts.map(([text, ...ws], i) => {
      const marks = ws.map((w): Mark => {
        const start = text.indexOf(w);
        return [start, start + w.length, words.findIndex((word) => word.text === w)];
      });
      return {
        pid: 700 + i,
        tid: 70,
        posted_at: 1797000000 - i * 86400,
        excerpts: stale.includes(i) ? [] : [{ text, marks: marks.sort(([a], [b]) => a - b) }],
      };
    }),
  };
}

const CROWD = person([
  ["上单对线打野团战", "上单", "对线", "打野", "团战"],
  ["上单和中单下路", "上单", "中单", "下路"],
  ["上单对线版本", "上单", "对线", "版本"],
  ["打野团战决赛", "打野", "团战", "决赛"],
]);

it("finds a word in a later excerpt and counts occurrences across the entire reply", () => {
  const data = person([["上单上单" + "甲".repeat(156), "上单"]]);
  data.words.push({ text: "打野", kind: "game", n: 1, posts: [0] });
  const excerpts = data.posts[0]!.excerpts;
  excerpts[0]!.marks.push([2, 4, 0]);
  excerpts.push({ text: "打野和上单", marks: [[0, 2, 1], [3, 5, 0]] });
  mountCloud(box, data);
  expect(box.querySelector(".lt-key span")!.textContent).toBe("这条回复里出现 3 次");
  expect(highlighted()).toEqual(["上单", "上单"]);
  word("打野").click();
  expect(highlighted()).toEqual(["打野"]);
});

it("ranks by total replies and pages through just the returned examples of a word or pattern", async () => {
  const data = person([
    ["打野", "打野"],
    ["打野中单是吧", "打野", "是吧", "中单"],
    ["上单", "上单"],
    ...Array.from({ length: 18 }, (): [string, string, string] => ["打野是吧", "打野", "是吧"]),
    ["是吧", "是吧"],
  ], [3]);
  data.replies = 50;
  data.words[0]!.n = 47;
  const tail = data.words[1]!;
  tail.kind = "tail";
  tail.n = 36;
  data.posts[1]!.excerpts = [
    { text: "打野" + "甲".repeat(158), marks: [[0, 2, 0]] },
    { text: "中单是吧", marks: [[0, 2, 2], [2, 4, 1]] },
  ];
  mountCloud(box, data);
  await vi.waitFor(() => expect(word("打野").getAttribute("aria-label")).toContain("47 条回复"));
  expect(title()).toBe("打野");
  word("是吧").click();
  expect(box.querySelector(".lt-key span")!.textContent).toBe("共 36 条回复，显示最近 20 条");
  box.querySelector<HTMLButtonElement>(".lt-piece [aria-label=下一条]")!.click();
  expect(box.querySelector(".lt-step span")!.textContent).toBe("2 / 20");

  const tabs = box.querySelectorAll<HTMLButtonElement>(".lt-groups button");
  tabs[1]!.click();
  const block = box.querySelector("details")!;
  expect(block.open).toBe(false);
  block.querySelector("summary")!.click();
  expect(block.querySelector("summary")!.textContent).toContain("36 条回复");
  expect(block.querySelectorAll(".lt-example")).toHaveLength(1);
  expect(block.querySelector("mark")!.textContent).toBe("是吧");
  expect(block.querySelector("a")!.href).toBe("https://ngabbs.com/read.php?pid=701");
  block.querySelector<HTMLButtonElement>("[aria-label=下一条]")!.click();
  expect(block.querySelector<HTMLElement>(".lt-example")!.hidden).toBe(true);
  expect(block.querySelector("a")!.href).toBe("https://ngabbs.com/read.php?pid=703");
  tabs[0]!.click();
  tabs[1]!.click();
  expect([...box.querySelectorAll(".lt-patterns .lt-step span")].map((s) => s.textContent)).toEqual(["2 / 20"]);
  block.querySelector<HTMLButtonElement>("[aria-label=上一条]")!.click();
  expect(block.querySelector(".lt-step span")!.textContent).toBe("1 / 20");
  expect(block.querySelector<HTMLElement>(".lt-example")!.hidden).toBe(false);
});

it("reserves only the selected cloud's height until its layout is ready", async () => {
  mountCloud(box, demoWords(81000000001));
  const words = box.querySelector<HTMLElement>(".lt-words")!;
  const first = words.style.minHeight;
  box.querySelectorAll<HTMLButtonElement>(".lt-groups button")[1]!.click();
  const pending = words.style.minHeight;
  expect(parseFloat(pending)).toBeLessThan(parseFloat(first));
  await vi.waitFor(() => expect(words.querySelector<HTMLElement>(".lt-art")?.style.height).toBe(pending));
  expect(words.style.minHeight).toBe("");
});

it("includes the rendered pattern titles and share stamp in the brush subset", () => {
  mountCloud(box, demoWords(81000000001));
  box.querySelector<HTMLButtonElement>(".lt-groups button:last-child")!.click();
  const titles = [...box.querySelectorAll(".lt-patterns strong")].map((node) => node.textContent);
  expect(titles).toEqual(expect.arrayContaining(["说实话……", "……是吧"]));
  const font = create(readFileSync("src/brush.woff2"));
  if (font.isCollection) throw new Error("Expected a single brush font");
  const missing = [...new Set(titles.join("") + "仅供娱乐")].filter((char) => !font.hasGlyphForCodePoint(char.codePointAt(0)!));
  expect(missing).toEqual([]);
});

it("keeps the inline quote choice across pages, words and lookups until collapsed", () => {
  const tail = "甲".repeat(60);
  const first = "上单来了。" + tail, second = "上单打野。" + tail;
  const data = person([[first, "上单"], [second, "上单", "打野"]]);
  mountCloud(box, data);
  const quote = () => box.querySelector(".lt-quote")!;
  const toggle = () => quote().querySelector("button")!.click();
  expect(quote().textContent).toBe("上单来了。…展开");
  toggle();
  box.querySelector<HTMLButtonElement>("[aria-label=下一条]")!.click();
  expect(quote().textContent).toBe(second + "收起");
  word("打野").click();
  expect(quote().textContent).toBe(second + "收起");
  mountCloud(box, data);
  expect(quote().textContent).toBe(first + "收起");
  toggle();
  expect(quote().textContent).toBe("上单来了。…展开");
});

it("switches on a mouse entering a word but only on a tap for touch", async () => {
  mountCloud(box, CROWD);
  await settle();
  expect(box.querySelector(".lt-art canvas")).not.toBeNull();
  expect(paint).toHaveBeenCalled();

  pointer(word("对线"), "pointerover", "touch");
  expect(title()).toBe("上单");
  word("对线").click();
  expect([title(), checked()]).toEqual(["对线", "对线"]);

  pointer(word("团战"), "pointerover", "mouse");
  expect([title(), checked()]).toEqual(["团战", "团战"]);
  expect(box.querySelector(".lt-quote mark")!.textContent).toBe("团战");
  expect(box.querySelector(".lt-quote")!.textContent).toBe("上单对线打野团战");
});

it("keeps the reading position while the pointer moves on to the quote", async () => {
  mountCloud(box, CROWD);
  await settle();
  const next = box.querySelector<HTMLButtonElement>("[aria-label=下一条]")!;
  next.click();
  pointer(word("上单"), "pointerover", "mouse");
  pointer(box.querySelector(".lt-quote")!, "pointerover", "mouse");
  expect(box.querySelector(".lt-step span")!.textContent).toBe("2 / 3");
  expect(box.querySelector(".lt-quote")!.textContent).toBe("上单和中单下路");
  pointer(word("对线"), "pointerover", "mouse");
  expect(box.querySelector(".lt-step span")!.textContent).toBe("1 / 2");
});

it("is one Tab stop whose arrow keys move between words and switch at once", async () => {
  mountCloud(box, CROWD);
  await settle();
  expect(radios().filter((b) => b.tabIndex === 0)).toEqual([box.querySelector("[aria-checked=true]")]);
  word("上单").focus();
  const seen = new Set<string>();
  for (const key of ["ArrowRight", "ArrowDown", "ArrowLeft", "ArrowUp", "ArrowRight"]) {
    box.querySelector<HTMLElement>("[aria-checked=true]")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    expect(document.activeElement).toBe(box.querySelector("[aria-checked=true]"));
    expect(title()).toBe(checked());
    seen.add(title()!);
    expect(radios().filter((b) => b.tabIndex === 0)).toHaveLength(1);
  }
  expect(seen.size).toBeGreaterThan(1);
});

it("shows a short list as a row, and only the date and the post once the text is gone", async () => {
  mountCloud(box, person([["上单一句", "上单"], ["上单两句", "上单", "打野"]], [1]));
  await settle();
  expect(box.querySelector(".lt-row")).not.toBeNull();
  expect(box.querySelector<HTMLElement>(".lt-groups")!.hidden).toBe(true);
  word("打野").click();
  expect(box.querySelector<HTMLElement>(".lt-quote")!.hidden).toBe(true);
  const link = box.querySelector<HTMLAnchorElement>(".lt-foot a")!;
  expect([link.textContent, link.href]).toEqual(["原帖", "https://ngabbs.com/read.php?pid=701"]);
  expect(link.getAttribute("aria-label")).toMatch(/月 \d+ 日的原帖$/);
});

it("keeps one focused word through mouse selection and a resize without stealing outside focus", async ({ onTestFinished }) => {
  let resize!: () => void;
  vi.stubGlobal("ResizeObserver", class {
    callback: () => void;
    constructor(callback: () => void) { this.callback = callback; }
    observe() { resize = this.callback; }
  });
  onTestFinished(() => { vi.unstubAllGlobals(); });
  mountCloud(box, CROWD);
  await settle();
  const link = box.querySelector<HTMLAnchorElement>(".lt-foot a")!;
  link.focus();
  pointer(word("对线"), "pointerover", "mouse");
  expect(document.activeElement).toBe(link);
  word("对线").focus();
  const target = word("团战");
  pointer(target, "pointerover", "mouse");
  expect(document.activeElement).toBe(target);
  expect(target.tabIndex).toBe(0);
  const left = target.getBoundingClientRect().left;
  Object.defineProperty(box.querySelector(".lt-words"), "clientWidth", { value: 430 });
  resize();
  await vi.waitFor(() => expect(word("团战").getBoundingClientRect().left).not.toBe(left));
  expect(document.activeElement).toBe(word("团战"));
});

it.for(["patterns", "person", "group"])("stops painting the previous cloud on a %s switch", async (to, { onTestFinished }) => {
  vi.useFakeTimers();
  let time = 0;
  const now = vi.spyOn(performance, "now").mockImplementation(() => time += 20);
  onTestFinished(() => { now.mockRestore(); vi.useRealTimers(); });
  const data = person([
    ["说实话上单对线团战，纸鸢 zx 和纸鸢zx", "说实话", "上单", "对线", "团战", "纸鸢 zx", "纸鸢zx"],
    ["说实话上单对线团战", "说实话", "上单", "对线", "团战"],
  ]);
  data.words[0]!.kind = "lead";
  mountCloud(box, data);
  const tabs = box.querySelectorAll<HTMLButtonElement>(".lt-groups button");
  if (to === "person") mountCloud(box, person([["决赛", "决赛"]]));
  else tabs[to === "patterns" ? 2 : 1]!.click();
  await vi.runAllTimersAsync();
  expect(paint).not.toHaveBeenCalled();
  if (to === "group") {
    expect([...tabs].map((b) => b.textContent)).toEqual(["张口就来4", "一笔带过2", "招牌语录1"]);
    expect(radios().map((b) => b.textContent)).toEqual(["纸鸢 zx", "纸鸢zx"]);
    expect(tabs[1]!.getAttribute("aria-pressed")).toBe("true");
    expect([title(), checked()]).toEqual(["纸鸢 zx", "纸鸢 zx"]);
    expect(highlighted()).toEqual(["纸鸢 zx"]);
  }
});
