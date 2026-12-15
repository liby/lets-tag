/** The ink box of a text drawn centred on the alphabetic baseline, as canvas `measureText` reports it. */
interface Ink {
  left: number;
  right: number;
  ascent: number;
  descent: number;
}
export type Measure = (text: string, font: string) => Ink;

/** A word placed in the cloud: a rectangle centred on (x, y), rotated by `angle`, half-sizes rx and ry. */
export interface Box {
  index: number;
  x: number;
  y: number;
  rx: number;
  ry: number;
  margin: number;
  angle: number;
  font: string;
  px: number;
  brush: boolean;
  /** Where the text origin sits relative to the centre, so that the ink is centred. */
  dx: number;
  dy: number;
}

interface Layout {
  height: number;
  boxes: Box[];
  /** Input indices for the overflow row. */
  missed: number[];
}

export const KAI = '"Kaiti SC", STKaiti, KaiTi, "AR PL UKai CN", serif';
export const latinWord = (text: string) => /^[a-zA-Z0-9 ]+$/.test(text);
export const SANS = '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif';
const GOLDEN = 2.39996323;
const MIN_PX = 12;

// Fixed spots for the leading words, as [x, y] offsets from the centre in fractions of the width and height,
// a tilt in degrees and a size in percent of the width. One set per cloud so that two clouds look different.
const SOME = [[0, 0, -5, 13], [-0.19, -0.235, 5, 8], [0.203, 0.195, 4, 8.7], [0.189, -0.208, -6, 8], [-0.171, 0.228, 6, 7.6], [-0.322, 0.01, -7, 7.4], [0.32, -0.05, 3, 6.9]];
const MANY = [
  [[0.01, -0.015, -5, 10.4], [-0.111, -0.187, -4, 13.6], [-0.145, 0.155, 4, 11.9], [0.171, 0.116, -7, 11.9], [0.165, -0.213, 7, 8.5], [-0.026, 0.275, 2, 7.25], [-0.335, 0.025, 7, 6.85], [0.327, -0.06, 6, 8.1], [0.056, -0.32, -6, 5.55]],
  [[0, 0, -6, 11.4], [-0.128, 0.15, 4, 12.2], [0.15, -0.175, 7, 8.8], [-0.12, -0.16, -4, 6.9], [0.151, 0.133, -6, 8.3], [-0.312, 0.006, 9, 7.25], [0.319, -0.012, -9, 6.8], [0.032, 0.286, 4, 6.15], [-0.04, -0.29, -7, 5.9]],
];

/** Separating-axis test for two rotated rectangles. */
function collides(a: Box, b: Box): boolean {
  const au = Math.cos(a.angle), av = Math.sin(a.angle), bu = Math.cos(b.angle), bv = Math.sin(b.angle);
  const dx = a.x - b.x, dy = a.y - b.y;
  const dot = Math.abs(au * bu + av * bv), cross = Math.abs(av * bu - au * bv);
  return Math.abs(dx * au + dy * av) < a.rx + b.rx * dot + b.ry * cross
    && Math.abs(dy * au - dx * av) < a.ry + b.rx * cross + b.ry * dot
    && Math.abs(dx * bu + dy * bv) < b.rx + a.rx * dot + a.ry * cross
    && Math.abs(dy * bu - dx * bv) < b.ry + a.rx * cross + a.ry * dot;
}

/** Half the width and height of the box's axis-aligned bounds. */
export function extent(b: Pick<Box, "rx" | "ry" | "angle">): [number, number] {
  const u = Math.abs(Math.cos(b.angle)), v = Math.abs(Math.sin(b.angle));
  return [u * b.rx + v * b.ry, v * b.rx + u * b.ry];
}

function* pack(words: { text: string }[], w: number, h: number, scale: number, variant: number, measure: Measure, final: boolean, brushFont: string, dense: boolean, floor: number) {
  const n = words.length;
  const few = n <= 12 && !dense;
  const hints = few ? SOME : MANY[variant]!;
  const boxes: (Box & { hx: number; hy: number })[] = [];
  const missed: number[] = [];
  for (const [r, { text }] of words.entries()) {
    const latin = latinWord(text);
    const hint = hints[r];
    const spin = r * GOLDEN + 0.4;
    const [ox, oy, deg, unit] = hint ?? [Math.cos(spin) * 0.25, Math.sin(spin) * 0.26, Math.sin(r * 13.7) * (latin ? 5 : 10), variant ? 4.27 + (r % 4) * 0.21 : 4.05 + (r % 4) * 0.15];
    const family = latin ? SANS : brushFont;
    const angle = (deg! * Math.PI) / 180;
    const ratio = few ? (hint ? 1 : 1.42) : n <= 27 ? (hint ? 1.04 : 1.14) : n > 45 ? 0.84 : 1;
    const target = unit! * ratio * (hint ? 1 : latin ? 1.12 : 1.08);
    const cap = (r === 0 ? 51 : r < 5 ? 33 : 27) / (latin ? 0.61 : 1) / [...text].length;
    const base = w * Math.min(cap, target) * 0.01 * scale;
    let box: (typeof boxes)[number] | null = null;
    for (let attempt = 0; attempt < 4 && !box; attempt++) {
      const px = Math.max(floor, base * (1 - 0.085 * attempt));
      const font = `${latin ? 700 : 400} ${px.toFixed(1)}px ${family}`;
      const ink = measure(text, font);
      const margin = Math.max(1.65, w * 0.0041);
      const rx = (ink.left + ink.right) / 2 + margin, ry = (ink.ascent + ink.descent) / 2 + margin;
      const [hx, hy] = extent({ rx, ry, angle });
      const b = { index: r, x: 0, y: 0, rx, ry, margin, angle, font, px, brush: !latin, hx, hy, dx: (ink.left - ink.right) / 2, dy: (ink.ascent - ink.descent) / 2 };
      let best = Infinity, first = -1;
      for (let i = 0; i < 5700; i++) {
        if (first >= 0 && i > first + (r < 9 ? 100 : 220)) break;
        const step = 0.0108 * Math.sqrt(i), a = i * GOLDEN + spin;
        const nx = ox! + step * Math.cos(a), ny = oy! + step * Math.sin(a);
        const x = w * (0.5 + nx), y = h * (0.5 + ny);
        if (x < hx + 4 || y < hy + 4 || x > w - hx - 4 || y > h - hy - 4) continue;
        // A wobbly outline, so the cloud does not read as an ellipse cut out of a rectangle.
        const d = Math.hypot(nx, ny), axis = Math.atan2(ny, nx);
        const limit = 0.474 + 0.013 * Math.sin(axis * 5) + 0.012 * Math.cos(axis * 3) + attempt * 0.012;
        if ((Math.abs(nx) + (0.48 * hx) / w) ** 2 + (Math.abs(ny) + (0.54 * hy) / h) ** 2 > limit * limit) continue;
        b.x = x;
        b.y = y;
        if (boxes.some((c) => Math.abs(c.x - x) < c.hx + hx && Math.abs(c.y - y) < c.hy + hy && collides(b, c))) continue;
        if (first === -1) first = i;
        const score = step * (r < 9 ? 1 : 0.33) + d * (r < 9 ? 0.17 : 0.88);
        if (score < best) {
          box = { ...b };
          best = score;
        }
        if (!i && r < 9) break;
      }
      if (px <= floor) break;
    }
    if (box) boxes.push(box);
    else if (final) missed.push(r);
    else return null;
    yield;
  }
  return { boxes, missed };
}

export function cloudHeight(n: number, w: number, dense = false) {
  if (!dense && n <= 12) return Math.round(w * (n <= 7 ? 0.47 : 0.56));
  return Math.round(n <= 30 ? Math.max(207, w * 0.64) : n <= 44 ? Math.max(242, w * 0.66) : Math.max(315, w * 0.78));
}

/** Pass the most frequent words first. Yielding after each word lets the browser paint between batches. */
export function* layoutCloud(words: { text: string }[], width: number, measure: Measure, variant = 0, brushFont = KAI, dense = false, floor = MIN_PX): Generator<void, Layout> {
  const n = words.length, w = width;
  const start = cloudHeight(n, w, dense);
  for (let j = 0; ; j++) {
    const height = start + Math.max(0, j - 5) * 24;
    const packed = yield* pack(words, w, height, Math.max(0.68, 1 - j * 0.05), variant, measure, j === 13, brushFont, dense, floor);
    if (packed) return { height, ...packed };
  }
}

export function nearest(points: { x: number; y: number }[], from: number, [ux, uy]: [number, number]): number {
  const o = points[from]!;
  let best = -1, score = Infinity;
  points.forEach((p, i) => {
    const dx = p.x - o.x, dy = p.y - o.y, along = dx * ux + dy * uy;
    if (along <= 0) return;
    const s = along + Math.abs(dx * uy - dy * ux) * 2.2;
    if (s < score) {
      score = s;
      best = i;
    }
  });
  return best;
}
