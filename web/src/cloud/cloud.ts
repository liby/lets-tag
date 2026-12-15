import "./cloud.css";
import type { UserWords } from "@lets-tag/shared";
import brushUrl from "../brush.woff2?url";
import { band, svgUrl } from "../strokes.ts";
import { el, formatDate, holdScroll, link, postUrl } from "../ui.ts";
import { groupWords, patternText, ROW_MAX, type Group } from "./groups.ts";
import { cloudHeight, KAI, latinWord, layoutCloud, nearest, type Box, type Measure } from "./layout.ts";
import { clip, matchWord, STOP } from "./quote.ts";
import type { Mark } from "./types.ts";

const PALETTE = ["#ac3219", "#2258b5", "#007455", "#b3366d", "#9a5500", "#7441a7", "#19698b", "#b04416", "#447314", "#884d29", "#9e365a", "#1c6e8b", "#20735a", "#88327d", "#8c5d00", "#4a51ae", "#b7392a", "#0a7074", "#81540b", "#664083"];
export const colour = (rank: number, palette = PALETTE) => palette[rank < 9 ? rank : (rank * 13 + 3) % palette.length]!;
export const NO_RED = PALETTE.filter((c) => !["#ac3219", "#b04416", "#b7392a"].includes(c));
const SLICE_MS = 10;
const ARROWS: Record<string, [number, number]> = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

const FONT_WAIT_MS = 2500;
let expanded = false;
let fontLoad: Promise<string> | undefined;

export function loadBrush() {
  return fontLoad ??= new FontFace("Ma Shan Zheng", `url("${brushUrl}")`).load().then((face) => {
    document.fonts.add(face);
    return `"Ma Shan Zheng", ${KAI}`;
  }, () => {
    fontLoad = undefined;
    return KAI;
  });
}

export function canvasMeasure(ctx = document.createElement("canvas").getContext("2d")!): Measure {
  ctx.textAlign = "center";
  return (text, font) => {
    ctx.font = font;
    const m = ctx.measureText(text);
    return { left: m.actualBoundingBoxLeft, right: m.actualBoundingBoxRight, ascent: m.actualBoundingBoxAscent, descent: m.actualBoundingBoxDescent };
  };
}

export function paint(c: CanvasRenderingContext2D, box: Box, text: string, ink: string) {
  c.save();
  c.translate(box.x, box.y);
  c.rotate(box.angle);
  c.font = box.font;
  drawWord(c, text, box.dx, box.dy, ink, box.brush ? box.px : 0);
  c.restore();
}

export function drawWord(c: CanvasRenderingContext2D, text: string, x: number, y: number, ink: string, brushPx: number) {
  c.fillStyle = c.strokeStyle = ink;
  // The brush font alone looks too thin on screen.
  if (brushPx) {
    c.lineWidth = brushPx * 0.017;
    c.lineJoin = "round";
    c.strokeText(text, x, y);
  }
  c.fillText(text, x, y);
}

export function timeSlice() {
  let deadline = performance.now() + SLICE_MS;
  return async () => {
    if (performance.now() < deadline) return;
    await new Promise((resolve) => setTimeout(resolve));
    deadline = performance.now() + SLICE_MS;
  };
}

function excerptNodes(text: string, marks: Mark[], [start, end]: [number, number], expandable = false): (Node | string)[] {
  const out: (Node | string)[] = [];
  if (start > 0 && !STOP.test(text[start - 1]!)) out.push("…");
  let at = start;
  for (const [a, b] of marks) {
    if (a < at || b > end) continue;
    out.push(text.slice(at, a), el("mark", "", text.slice(a, b)));
    at = b;
  }
  out.push(text.slice(at, end));
  if (expandable || (end < text.length && !STOP.test(text[end - 1]!))) out.push("…");
  return out;
}

function setSource(time: HTMLTimeElement, source: HTMLAnchorElement, post: UserWords["posts"][number]) {
  time.textContent = formatDate(post.posted_at);
  time.dateTime = new Date(post.posted_at * 1000).toISOString();
  source.href = postUrl(post.pid);
  source.setAttribute("aria-label", time.textContent + "的原帖");
}

function pager(turn: (pos: number) => void) {
  const prev = el("button", "icon"), count = el("span"), next = el("button", "icon");
  prev.setAttribute("aria-label", "上一条");
  next.setAttribute("aria-label", "下一条");
  const element = el("div", "lt-step", prev, count, next);
  function update(pos: number, pages: number) {
    element.hidden = pages < 2;
    count.textContent = `${pos + 1} / ${pages}`;
    prev.onclick = () => turn((pos + pages - 1) % pages);
    next.onclick = () => turn((pos + 1) % pages);
  }
  return { element, update };
}

export function mountCloud(container: HTMLElement, data: UserWords = { replies: 0, words: [], posts: [] }, font = loadBrush()) {
  const groups = groupWords(data.words);
  container.replaceChildren();
  const brush = Promise.race([font, new Promise<string>((resolve) => setTimeout(() => resolve(KAI), FONT_WAIT_MS))]);
  if (!groups.length) return { words: data.words, groups, brush, active: null };
  const measure = canvasMeasure();
  const root = el("div", "lt-cloud");
  const tabs = el("div", "lt-groups");
  tabs.setAttribute("role", "group");
  tabs.setAttribute("aria-label", "词云分组");
  const words = el("div", "lt-words");
  words.setAttribute("role", "radiogroup");
  words.setAttribute("aria-label", "TA 回复里的用词");
  const patterns = el("div", "lt-patterns");
  const piece = el("div", "lt-piece");
  const title = el("b"), stats = el("span");
  const content = el("span");
  const more = el("button", "lt-more text-action");
  const quote = el("p", "lt-quote", content, more);
  const time = el("time");
  const source = link("原帖", "");
  const step = pager((page) => {
    pos = page;
    renderQuote();
  });
  const foot = el("div", "lt-foot", time, source, step.element);
  piece.append(el("div", "lt-key", title, stats), foot, quote);
  const vocabulary = el("div", "", words, piece);
  root.append(tabs, vocabulary, patterns);
  container.append(root);
  root.setAttribute("aria-busy", "true");
  void brush.then((family) => {
    root.style.setProperty("--brush", family);
    root.removeAttribute("aria-busy");
  });

  let group: Group = groups[0]!;
  let selected = -1, pos = 0, width = 0, run = 0;
  let buttons = new Map<number, HTMLButtonElement>();

  async function renderWords() {
    const id = ++run;
    const stale = () => id !== run || !root.isConnected;
    width = words.clientWidth;
    const list = group.words;
    const made = new Map<number, HTMLButtonElement>();
    const wordButton = (rank: number) => {
      const w = data.words[list[rank]!]!;
      const b = el("button", "lt-word");
      b.dataset.word = String(list[rank]);
      b.setAttribute("role", "radio");
      b.setAttribute("aria-label", `${w.text}，${w.n} 条回复`);
      made.set(list[rank]!, b);
      return b;
    };
    const row = (ranks: number[], className: string) => {
      const line = el("div", className);
      for (const rank of ranks) {
        const b = wordButton(rank);
        b.style.setProperty("--word", colour(rank));
        b.textContent = data.words[list[rank]!]!.text;
        b.classList.toggle("latin", latinWord(b.textContent));
        line.append(b);
      }
      return line;
    };
    const parts: HTMLElement[] = [];
    if (list.length <= ROW_MAX) parts.push(row(list.map((_, r) => r), "lt-row"));
    else {
      if (!width) return;
      words.style.minHeight = cloudHeight(list.length, width) + "px";
      const family = await brush;
      if (stale()) return;
      const steps = layoutCloud(list.map((i) => data.words[i]!), width, measure, groups.indexOf(group), family);
      const pause = timeSlice();
      let step = steps.next();
      for (; !step.done; step = steps.next()) {
        await pause();
        if (stale()) return;
      }
      const laid = step.value;
      const art = el("div", "lt-art");
      art.style.height = `${laid.height}px`;
      const canvas = el("canvas");
      const dpr = Math.min(3, Math.max(2, devicePixelRatio));
      canvas.width = Math.ceil(width * dpr);
      canvas.height = Math.ceil(laid.height * dpr);
      // Flush each word on a CPU canvas so Chrome doesn't rasterise the whole cloud in one frame.
      const c = canvas.getContext("2d", { willReadFrequently: true })!;
      c.scale(dpr, dpr);
      c.textAlign = "center";
      for (const box of laid.boxes) {
        const b = wordButton(box.index);
        const { rx, ry, margin } = box;
        b.style.cssText = `width:${rx * 2}px;height:${ry * 2}px;left:${box.x - rx}px;top:${box.y - ry}px;transform:rotate(${box.angle}rad)`;
        const path = band(margin, margin, 2 * (rx - margin), 2 * (ry - margin));
        b.style.setProperty("--word-band", svgUrl(path, 2 * rx, 2 * ry));
        paint(c, box, data.words[list[box.index]!]!.text, colour(box.index));
        c.getImageData(0, 0, 1, 1);
        art.append(b);
        await pause();
        if (stale()) return;
      }
      art.append(canvas);
      parts.push(art);
      if (laid.missed.length) parts.push(row(laid.missed, "lt-row lt-rest"));
    }
    const focused = words.contains(document.activeElement);
    words.replaceChildren(...parts);
    words.style.minHeight = "";
    buttons = made;
    check(focused);
  }

  function renderQuote() {
    holdScroll();
    const w = data.words[selected]!;
    const post = data.posts[w.posts[pos]!]!;
    const { excerpt, count } = matchWord(post.excerpts, selected);
    piece.style.setProperty("--word", colour(group.words.indexOf(selected)));
    title.textContent = w.text;
    title.classList.toggle("latin", latinWord(w.text));
    if (w.n > w.posts.length) {
      stats.textContent = `共 ${w.n} 条回复，显示最近 ${w.posts.length} 条`;
    } else if (w.n > 1) {
      const topics = new Set(w.posts.map((p) => data.posts[p]!.tid)).size;
      stats.textContent = `${w.n} 条回复 · ${topics === 1 ? "同一主题" : `${topics} 个主题`}`;
    } else {
      stats.textContent = count > 1 ? `这条回复里出现 ${count} 次` : "只在这条回复里出现";
    }
    quote.hidden = !excerpt;
    if (excerpt) {
      const { text, marks } = excerpt;
      const range = clip(text, marks, width < 345 ? 39 : width <= 410 ? 48 : 57);
      const trimmed = range[0] > 0 || range[1] < text.length;
      content.replaceChildren(...excerptNodes(text, marks, expanded ? [0, text.length] : range, trimmed && !expanded));
      more.textContent = trimmed ? (expanded ? "收起" : "展开") : "";
      more.setAttribute("aria-expanded", String(expanded));
    } else content.replaceChildren();
    setSource(time, source, post);
    step.update(pos, w.posts.length);
  }

  function check(focused = words.contains(document.activeElement)) {
    for (const [i, b] of buttons) {
      b.setAttribute("aria-checked", String(i === selected));
      b.tabIndex = i === selected ? 0 : -1;
    }
    if (focused) buttons.get(selected)!.focus();
  }

  function select(index: number) {
    if (index === selected) return;
    selected = index;
    pos = 0;
    check();
    renderQuote();
  }

  function renderPatterns(patternsGroup: Group) {
    patterns.append(...patternsGroup.words.map((index, rank) => {
      const w = data.words[index]!;
      const block = el("details");
      block.style.setProperty("--word", colour(rank));
      const phrase = patternText(w);
      block.append(el("summary", "", el("strong", latinWord(w.text) ? "latin" : "", phrase), el("small", "", `${w.n} 条回复`)));
      const line = el("p", "lt-example");
      const date = el("time"), source = link("原帖", "");
      const pages = pager(showExample);
      function showExample(page: number) {
        const post = data.posts[w.posts[page]!]!;
        setSource(date, source, post);
        const { excerpt } = matchWord(post.excerpts, index);
        line.hidden = !excerpt;
        if (excerpt) {
          const { text, marks } = excerpt;
          line.replaceChildren(...excerptNodes(text, marks, clip(text, marks, 44)));
        } else line.replaceChildren();
        pages.update(page, w.posts.length);
      }
      block.append(el("div", "lt-foot", date, source, pages.element), line);
      showExample(0);
      return block;
    }));
  }

  function show(next: Group) {
    holdScroll();
    group = next;
    const active = tabs.children[groups.indexOf(group)];
    for (const b of tabs.children) b.setAttribute("aria-pressed", String(b === active));
    vocabulary.hidden = !!group.patterns;
    patterns.hidden = !group.patterns;
    if (group.patterns) {
      ++run;
      return;
    }
    selected = group.words[0]!;
    pos = 0;
    words.replaceChildren();
    buttons = new Map();
    void renderWords();
    renderQuote();
  }

  tabs.hidden = groups.length < 2;
  for (const g of groups) {
    if (g.patterns) renderPatterns(g);
    const b = el("button", "", g.name, el("span", "", String(g.words.length)));
    b.onclick = () => g !== group && show(g);
    tabs.append(b);
  }

  words.addEventListener("pointerover", (e) => {
    const b = (e.target as Element).closest<HTMLElement>(".lt-word");
    if (b && e.pointerType === "mouse" && !e.buttons) select(Number(b.dataset.word));
  });
  words.addEventListener("click", (e) => {
    const b = (e.target as Element).closest<HTMLElement>(".lt-word");
    if (b) return select(Number(b.dataset.word));
    // Small words are hard to hit with a fingertip.
    let best: HTMLElement | null = null, gap = 14;
    for (const button of buttons.values()) {
      const r = button.getBoundingClientRect();
      const d = Math.hypot(Math.max(0, r.left - e.clientX, e.clientX - r.right), Math.max(0, r.top - e.clientY, e.clientY - r.bottom));
      if (d < gap) [best, gap] = [button, d];
    }
    if (best) select(Number(best.dataset.word));
  });
  words.addEventListener("keydown", (e) => {
    const dir = ARROWS[e.key];
    if (!dir) return;
    e.preventDefault();
    const list = [...buttons.values()];
    const points = list.map((b) => {
      const r = b.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    });
    const to = list[nearest(points, list.indexOf(buttons.get(selected)!), dir)];
    if (!to) return;
    select(Number(to.dataset.word));
  });
  more.onclick = () => {
    expanded = !expanded;
    renderQuote();
  };
  const resize = new ResizeObserver(() => {
    if (!root.isConnected) return resize.disconnect();
    if (group.patterns || !words.clientWidth || words.clientWidth === width) return;
    void renderWords();
    renderQuote();
  });
  resize.observe(root);

  show(group);
  return { words: data.words, groups, brush, get active() { return container.hidden ? null : group; } };
}

export type CloudView = ReturnType<typeof mountCloud>;
