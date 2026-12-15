import { canvasMeasure, colour, drawWord, NO_RED, paint, timeSlice, type CloudView } from "./cloud/cloud.ts";
import { patternText, PATTERN_GAP, ROW_MAX, SHARE_STAMP, type Group } from "./cloud/groups.ts";
import { extent, latinWord, layoutCloud, SANS, type Box } from "./cloud/layout.ts";
import { qrModules } from "./qr.ts";
import { band } from "./strokes.ts";

export interface Row {
  text: string;
  seal?: "实锤" | "疑似";
}

export const IMAGE_WIDTH = 1080;
const MARGIN = 72;
const ROW_HEIGHT = 90;
const FIRST_ROW = 368;
const NAME_Y = 252;
const END_MARGIN = 84;
const SLOT_GAP = 48;
const CAN_INK = { x: 4, y: 2, w: 56, h: 60 };
const SEAL = { w: 96, h: 54, radius: 7, dx: 74, dy: -17, firm: -6, tentative: -3, line: 2.5 };

const CAN_MAX = 152;
const JOKE = { h: 52, pad: 16, turn: -4 };
const READ_PX = 40;
const NAME_PX = 80;
const NAME_MIN = 56;
const NAME_STEP = 70;
const NOTE = "昵称未核验";
const NOTE_GAP = 24;
const NOTE_LINE = 60;
const ROW_PX = 48;
const SEAL_ROOM = 140;
const CLOUD_WIDTH = IMAGE_WIDTH - MARGIN * 2;
const CLOUD_WORDS = 24;
const AREA_HEIGHT = 520;
const AREA_GAP = 56;
const TOP_WORD_PX = 180;
const DENSE_MIN = 8;
const WORD_SPAN = 0.8;
const LINE_PX = [104, 96] as const;
const LINE_HEIGHT = 150;
const LIST_PX = [76, 68, 62, 58, 54];
const SHARE_QUOTES = LIST_PX.length;
const LIST_GAP = 24;

type Context = CanvasRenderingContext2D;
const style = getComputedStyle(document.documentElement);
const ink = (key: string) => style.getPropertyValue(key).trim();
const sans = style.fontFamily;
const nameFont = (px: number) => `700 ${px}px ${sans}`;
const rowFont = (px: number) => `600 ${px}px ${sans}`;
const tint = (rank: number) => colour(rank, NO_RED);

function angle(firm: boolean) {
  return (firm ? SEAL.firm : SEAL.tentative) * Math.PI / 180;
}

function rowInk(ctx: Context, { text, seal }: Row, y: number) {
  ctx.font = rowFont(ROW_PX);
  const m = ctx.measureText(text);
  let top = y - m.actualBoundingBoxAscent, bottom = y + m.actualBoundingBoxDescent;
  if (seal) {
    const firm = seal === "实锤";
    const turn = Math.abs(angle(firm));
    const reach = (SEAL.w / 2 - SEAL.radius) * Math.sin(turn) + (SEAL.h / 2 - SEAL.radius) * Math.cos(turn)
      + SEAL.radius + (firm ? 0 : SEAL.line / 2);
    top = Math.min(top, y + SEAL.dy - reach);
    bottom = Math.max(bottom, y + SEAL.dy + reach);
  }
  return { top, bottom };
}

function drawStampText(ctx: Context, text: string, m: TextMetrics) {
  ctx.fillText(text, (m.actualBoundingBoxLeft - m.actualBoundingBoxRight) / 2, (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2);
}

function drawHeader(ctx: Context, brush: string) {
  ctx.fillStyle = ink("--brand");
  ctx.font = "700 44px LTRound, sans-serif";
  ctx.fillText("Let's Tag", MARGIN, 108);
  const divider = MARGIN + ctx.measureText("Let's Tag").width + 22;
  ctx.fillStyle = ink("--sand");
  ctx.fillRect(divider, 74, 2, 42);
  ctx.fillStyle = ink("--oak");
  ctx.font = `34px ${sans}`;
  ctx.fillText("红叉区成分表", divider + 24, 106);

  ctx.font = `36px ${brush}`;
  const m = ctx.measureText(SHARE_STAMP);
  const w = m.width + JOKE.pad * 2;
  ctx.save();
  ctx.translate(IMAGE_WIDTH - MARGIN - w / 2 - 2, 94);
  ctx.rotate(JOKE.turn * Math.PI / 180);
  ctx.strokeStyle = ctx.fillStyle = ink("--outline");
  ctx.lineWidth = SEAL.line;
  ctx.setLineDash([7, 5]);
  ctx.beginPath();
  ctx.roundRect(-w / 2, -JOKE.h / 2, w, JOKE.h, SEAL.radius);
  ctx.stroke();
  drawStampText(ctx, SHARE_STAMP, m);
  ctx.restore();
}

const segmenter = new Intl.Segmenter("zh", { granularity: "grapheme" });
const graphemes = (text: string) => Array.from(segmenter.segment(text), (x) => x.segment);

function cut(ctx: Context, text: string, width: number, suffix = "") {
  if (ctx.measureText(text).width <= width) return text;
  const parts = graphemes(text.slice(0, text.length - suffix.length));
  const end = suffix === PATTERN_GAP ? suffix : "…" + suffix;
  while (parts.length && ctx.measureText(parts.join("") + end).width > width) parts.pop();
  return parts.join("") + end;
}

function shrink(ctx: Context, font: (px: number) => string, text: string, width: number, max: number, min: number, gapEm = 0) {
  for (let px = max; ; px--) {
    ctx.font = font(px);
    if (px === min || ctx.measureText(text).width + px * gapEm <= width) return px;
  }
}

function wrap(ctx: Context, text: string, first: number, rest: number) {
  const lines: string[] = [];
  let line = "";
  for (const g of graphemes(text)) {
    if (!line && g === " ") continue;
    if (!line || ctx.measureText(line + g).width <= (lines.length ? rest : first)) {
      line += g;
      continue;
    }
    const at = line.lastIndexOf(" ");
    if (g === " ") {
      lines.push(line);
      line = "";
    } else if (at > 0) {
      lines.push(line.slice(0, at));
      line = line.slice(at + 1) + g;
    } else {
      lines.push(line);
      line = g;
    }
  }
  if (line) lines.push(line);
  return lines;
}

function nameBlock(ctx: Context, name: string, unverified: boolean, first: number, rest = first) {
  ctx.font = `${READ_PX}px ${sans}`;
  const noteWidth = unverified ? ctx.measureText(NOTE).width + NOTE_GAP : 0;
  const px = shrink(ctx, nameFont, name, first - noteWidth, NAME_PX, NAME_MIN);
  const lines = wrap(ctx, name, first, rest);
  const last = ctx.measureText(lines.at(-1)!);
  const ownLine = unverified && last.width + noteWidth > (lines.length > 1 ? rest : first);
  const extra = (lines.length - 1) * NAME_STEP + (ownLine ? NOTE_LINE : 0);
  const noteX = ownLine ? MARGIN : MARGIN + last.width + NOTE_GAP;
  const top = NAME_Y + (lines.length - 1) * NAME_STEP - last.actualBoundingBoxAscent;
  return { px, lines, extra, top, noteX: unverified ? noteX : null };
}

function drawName(ctx: Context, block: ReturnType<typeof nameBlock>) {
  ctx.font = nameFont(block.px);
  const full = ctx.measureText("国");
  block.lines.forEach((line, i) => {
    const y = NAME_Y + i * NAME_STEP;
    const m = ctx.measureText(line);
    ctx.fillStyle = ink("--marker");
    ctx.fill(new Path2D(band(MARGIN - m.actualBoundingBoxLeft, y - full.actualBoundingBoxAscent,
      m.actualBoundingBoxLeft + m.actualBoundingBoxRight, full.actualBoundingBoxAscent + full.actualBoundingBoxDescent)));
    ctx.fillStyle = ink("--name");
    ctx.fillText(line, MARGIN, y);
  });
  if (block.noteX !== null) {
    ctx.font = `${READ_PX}px ${sans}`;
    ctx.fillStyle = ink("--oak");
    ctx.fillText(NOTE, block.noteX, NAME_Y + block.extra);
  }
}

function drawRow(ctx: Context, row: Row, y: number, width: number) {
  const { seal } = row;
  const firm = seal === "实锤";
  const gapEm = seal && /[a-z0-9][粉黑]$/i.test(row.text) ? 1 / 8 : 0;
  const px = shrink(ctx, rowFont, row.text, width, ROW_PX, READ_PX, gapEm);
  const gap = px * gapEm;
  let text = cut(ctx, row.text, width - gap, seal ? row.text.slice(-1) : "");
  ctx.fillStyle = ink(!seal ? "--oak" : firm ? "--stamp" : "--tentative");
  let x = MARGIN;
  if (gap && text === row.text) {
    const name = text.slice(0, -1);
    ctx.fillText(name, x, y);
    x += ctx.measureText(name).width + gap;
    text = text.slice(-1);
  }
  ctx.fillText(text, x, y);
  if (!seal) return;
  const end = x + ctx.measureText(text).width;
  ctx.save();
  ctx.translate(end + SEAL.dx, y + SEAL.dy);
  ctx.rotate(angle(firm));
  ctx.beginPath();
  ctx.roundRect(-SEAL.w / 2, -SEAL.h / 2, SEAL.w, SEAL.h, SEAL.radius);
  if (firm) {
    ctx.fillStyle = ink("--seal");
    ctx.fill();
    ctx.fillStyle = ink("--page");
  } else {
    ctx.strokeStyle = ctx.fillStyle = ink("--outline");
    ctx.lineWidth = SEAL.line;
    ctx.setLineDash([7, 5]);
    ctx.stroke();
  }
  ctx.font = "38px LTBrush, KaiTi, serif";
  drawStampText(ctx, seal, ctx.measureText(seal));
  ctx.restore();
}

function drawSlot(ctx: Context, top: number, size: number, url: string, can?: HTMLImageElement) {
  const right = IMAGE_WIDTH - MARGIN;
  if (url) {
    const modules = qrModules(url);
    const edge = (i: number) => Math.round(i * size / modules.length);
    ctx.fillStyle = ink("--brand");
    modules.forEach((row, y) => row.forEach((dark, x) => {
      if (dark) ctx.fillRect(right - size + edge(x), top + edge(y), edge(x + 1) - edge(x), edge(y + 1) - edge(y));
    }));
  } else if (can) {
    const { x, y, w, h } = CAN_INK;
    const scale = can.naturalWidth / 64;
    const height = Math.min(size, CAN_MAX);
    const width = height * w / h;
    ctx.drawImage(can, x * scale, y * scale, w * scale, h * scale, right - width, top + size - height, width, height);
  }
}

function dashed(ctx: Context, y: number) {
  ctx.save();
  ctx.strokeStyle = ink("--dash");
  ctx.lineWidth = 2;
  ctx.setLineDash([10, 8]);
  ctx.beginPath();
  ctx.moveTo(MARGIN, y);
  ctx.lineTo(IMAGE_WIDTH - MARGIN, y);
  ctx.stroke();
  ctx.restore();
}

function drawLines(ctx: Context, texts: string[], top: number, brush: string) {
  const gap = LINE_PX[1] * 0.6;
  const words = texts.map((text, rank) => {
    const latin = latinWord(text);
    const font = (px: number) => latin ? `700 ${px}px ${sans}` : `${px}px ${brush}`;
    const size = LINE_PX[rank ? 1 : 0] * (latin ? 0.86 : 1);
    ctx.font = font(size);
    return { text, rank, size, font, latin, width: ctx.measureText(text).width };
  });
  const splits = [[words]];
  if (words.length === ROW_MAX) {
    const at = words[0]!.width >= words[2]!.width ? 1 : 2;
    splits.push([words.slice(0, at), words.slice(at)]);
  }
  splits.push(words.map((w) => [w]));
  for (const lines of splits) {
    const across = Math.max(...lines.map((line) => line.reduce((sum, w) => sum + w.width + gap, -gap)));
    const tall = lines.reduce((sum, line) => sum + Math.max(...line.map((w) => w.size)), 0);
    const k = Math.min(1, CLOUD_WIDTH / across, LINE_HEIGHT / (tall * 1.15));
    if (lines.length < words.length && words.some((w) => w.size * k < READ_PX)) continue;
    const rows = lines.map((line) => {
      const items = line.map(({ text, rank, font, size, latin }) => {
        const px = Math.max(READ_PX, size * k);
        ctx.font = font(px);
        text = cut(ctx, text, CLOUD_WIDTH);
        return { text, rank, brushPx: latin ? 0 : px, font: ctx.font, m: ctx.measureText(text) };
      });
      const ascent = Math.max(...items.map(({ m }) => m.actualBoundingBoxAscent));
      const descent = Math.max(...items.map(({ m }) => m.actualBoundingBoxDescent));
      return { items, ascent, descent };
    });
    const space = gap * k / 4;
    const height = rows.reduce((sum, row) => sum + row.ascent + row.descent + space, -space);
    let y = top + (LINE_HEIGHT - height) / 2;
    for (const row of rows) {
      y += row.ascent;
      let x = MARGIN;
      for (const item of row.items) {
        ctx.font = item.font;
        drawWord(ctx, item.text, x, y, tint(item.rank), item.brushPx);
        x += item.m.width + gap * k;
      }
      y += row.descent + space;
    }
    return;
  }
}

function drawQuotes(ctx: Context, quotes: { text: string; count: string }[], top: number, height: number, brush: string) {
  const font = (px: number) => `${px}px ${brush}`;
  let bottom = -LIST_GAP * 2;
  const rows = quotes.map(({ text, count }, rank) => {
    const px = LIST_PX[rank]!;
    ctx.font = font(px);
    const m = ctx.measureText(text);
    const baseline = bottom + LIST_GAP * 2 + m.actualBoundingBoxAscent;
    bottom = baseline + m.actualBoundingBoxDescent;
    return { text, count, rank, px, baseline, bottom };
  });
  const start = top + (height - bottom) / 2;
  for (const row of rows) {
    const y = start + row.baseline;
    ctx.font = rowFont(READ_PX);
    ctx.fillStyle = ink("--oak");
    ctx.textAlign = "right";
    ctx.fillText(row.count, IMAGE_WIDTH - MARGIN, y);
    ctx.textAlign = "left";
    const width = CLOUD_WIDTH - ctx.measureText(row.count).width - SLOT_GAP;
    const px = shrink(ctx, font, row.text, width, row.px, READ_PX);
    const text = cut(ctx, row.text, width, row.text.endsWith(PATTERN_GAP) ? PATTERN_GAP : "");
    drawWord(ctx, text, MARGIN, y, tint(row.rank), px);
    if (row !== rows.at(-1)) dashed(ctx, Math.round(start + row.bottom + LIST_GAP) + 0.5);
  }
}

function frame(boxes: Box[]) {
  let left = Infinity, right = -Infinity, top = Infinity, bottom = -Infinity;
  for (const { x, y, rx, ry, angle, margin } of boxes) {
    const [hx, hy] = extent({ rx: rx - margin, ry: ry - margin, angle });
    left = Math.min(left, x - hx);
    right = Math.max(right, x + hx);
    top = Math.min(top, y - hy);
    bottom = Math.max(bottom, y + hy);
  }
  const scale = Math.min(CLOUD_WIDTH / (right - left), AREA_HEIGHT / (bottom - top), TOP_WORD_PX / Math.max(...boxes.map((b) => b.px)));
  return { boxes, scale, left, top, x: (IMAGE_WIDTH - (right - left) * scale) / 2, y: (AREA_HEIGHT - (bottom - top) * scale) / 2 };
}

async function cloudArt(texts: string[], variant: number, brush: string) {
  const ctx = document.createElement("canvas").getContext("2d")!;
  const width = CLOUD_WIDTH * WORD_SPAN;
  const words = texts.map((text) => {
    ctx.font = latinWord(text) ? `700 ${READ_PX}px ${SANS}` : `${READ_PX}px ${brush}`;
    return { text: cut(ctx, text, width) };
  });
  const measure = canvasMeasure(ctx);
  const pause = timeSlice();
  async function lay(n: number, floor = READ_PX) {
    const steps = layoutCloud(words.slice(0, n), CLOUD_WIDTH, measure, variant, brush, n >= DENSE_MIN, floor);
    for (let step = steps.next(); ; step = steps.next()) {
      if (step.done) return frame(step.value.boxes);
      await pause();
    }
  }

  let best = await lay(words.length);
  let hi = words.length;
  const fits = ({ boxes, scale }: typeof best, n: number) => boxes.length === n && boxes.every((b) => b.px * scale >= READ_PX);
  if (!fits(best, hi)) {
    if (best.scale < 1 && best.boxes.length === hi) best = await lay(hi, READ_PX / best.scale);
    const stop = best.boxes.findIndex((b, i) => b.index !== i || b.px * best.scale < READ_PX);
    if (stop >= 0) best = frame(best.boxes.slice(0, Math.max(1, stop)));
    while (hi - best.boxes.length > 1) {
      const n = (hi + best.boxes.length) >> 1;
      const candidate = await lay(n);
      if (fits(candidate, n)) best = candidate;
      else hi = n;
    }
  }
  return { ...best, words };
}

export function sheet(ctx: Context, name: string, unverified: boolean, rows: Row[], view: CloudView, group: Group | null) {
  const model: Row = { text: "国", seal: "实锤" };
  const single = rows.length === 1;
  ctx.font = nameFont(NAME_PX);
  const areaStart = Math.ceil(NAME_Y + ctx.measureText("国").actualBoundingBoxDescent + AREA_GAP);
  const besideName = !group && single;
  let block: ReturnType<typeof nameBlock>;
  if (besideName) {
    const ascent = ctx.measureText(name).actualBoundingBoxAscent;
    const bottom = rowInk(ctx, rows[0]!, FIRST_ROW).bottom;
    const first = CLOUD_WIDTH - SLOT_GAP - Math.ceil(bottom - NAME_Y + ascent);
    block = nameBlock(ctx, name, unverified, first);
    // A verification note on its own line makes the square reach farther left.
    const size = Math.ceil(bottom + block.extra) - Math.floor(block.top);
    const width = CLOUD_WIDTH - SLOT_GAP - size;
    if (width < first) block = nameBlock(ctx, name, unverified, width);
  } else {
    ctx.font = rowFont(ROW_PX);
    const first = group ? CLOUD_WIDTH - ctx.measureText(group.name).width - SLOT_GAP : CLOUD_WIDTH;
    block = nameBlock(ctx, name, unverified, first, CLOUD_WIDTH);
  }
  const items = group ? group.words.slice(0, group.patterns ? SHARE_QUOTES : CLOUD_WORDS).map((i) => view.words[i]!) : [];
  const quotes = group?.patterns ? items.map((w) => ({ text: patternText(w), count: `${w.n} 条回复` })) : null;
  const texts = items.map((w) => w.text);
  const areaHeight = quotes ? LIST_PX.slice(0, quotes.length).reduce((sum, px) => sum + px + LIST_GAP * 2, -LIST_GAP * 2)
    : texts.length <= ROW_MAX ? LINE_HEIGHT : AREA_HEIGHT;
  const areaTop = areaStart + block.extra;
  const end = areaTop + areaHeight;
  const firstRow = group ? Math.ceil(end + AREA_GAP * 1.5 - rowInk(ctx, model, 0).top) : FIRST_ROW + block.extra;
  const centered = group && single;
  const lastRow = firstRow + (centered ? 1 : rows.length - 1) * ROW_HEIGHT;
  const top = Math.floor(besideName ? block.top : rowInk(ctx, centered ? model : rows[0]!, firstRow).top);
  const size = Math.ceil(rowInk(ctx, centered ? model : rows.at(-1)!, lastRow).bottom) - top;
  const height = lastRow + END_MARGIN;
  let layout: ReturnType<typeof cloudArt> | undefined;

  function prepare(brush: string) {
    if (group && !quotes && texts.length > ROW_MAX) return layout ??= cloudArt(texts, view.groups.indexOf(group), brush);
  }

  function draw(brush: string, art: Awaited<typeof layout>, url: string, can?: HTMLImageElement) {
    ctx.fillStyle = ink("--page");
    ctx.fillRect(0, 0, IMAGE_WIDTH, height);
    drawHeader(ctx, brush);
    drawName(ctx, block);
    let description = "";
    if (group) {
      ctx.font = rowFont(ROW_PX);
      ctx.fillStyle = ink("--oak");
      ctx.textAlign = "right";
      ctx.fillText(group.name, IMAGE_WIDTH - MARGIN, NAME_Y);
      ctx.textAlign = "left";
      let listed = texts;
      if (quotes) {
        drawQuotes(ctx, quotes, areaTop, areaHeight, brush);
        listed = quotes.map((q) => `${q.text}（${q.count}）`);
      } else if (art) {
        ctx.save();
        ctx.translate(art.x, areaTop + art.y);
        ctx.scale(art.scale, art.scale);
        ctx.translate(-art.left, -art.top);
        ctx.textAlign = "center";
        for (const b of art.boxes) paint(ctx, b, art.words[b.index]!.text, tint(b.index));
        ctx.restore();
        listed = texts.slice(0, art.boxes.length);
      } else drawLines(ctx, texts, areaTop, brush);
      dashed(ctx, Math.round(end + AREA_GAP * 0.75) + 0.5);
      description = group.name + "：" + listed.slice(0, 5).join("、") + (listed.length > 5 ? "等" : "");
    }
    rows.forEach((row, i) => drawRow(ctx, row, firstRow + (centered ? 0.5 : i) * ROW_HEIGHT, CLOUD_WIDTH - size - SLOT_GAP - SEAL_ROOM));
    drawSlot(ctx, top, size, url, can);
    return description;
  }
  return { height, prepare, draw };
}
