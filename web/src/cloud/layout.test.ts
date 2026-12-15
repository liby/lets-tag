import { describe, expect, it } from "vitest";
import { fakeMeasure } from "./fake-measure.ts";
import { KAI, layoutCloud, nearest, type Box } from "./layout.ts";

const SYLLABLES = "青柠纸鸢石榴北南风雨山川云海星火林木桥灯";
const words = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    text: i % 6 === 2 ? `Tm${i}` : Array.from({ length: 2 + (i % 5) }, (_, k) => SYLLABLES[(i * 7 + k * 3) % SYLLABLES.length]).join(""),
  }));

function run(n: number, width: number) {
  const steps = layoutCloud(words(n), width, fakeMeasure);
  for (let s = steps.next(); ; s = steps.next()) if (s.done) return s.value;
}

const corners = (b: Box) => {
  const u = Math.cos(b.angle), v = Math.sin(b.angle);
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => [b.x + i! * b.rx * u - j! * b.ry * v, b.y + i! * b.rx * v + j! * b.ry * u] as const);
};

// Two convex quadrilaterals overlap unless one of their edge normals separates them.
function overlap(a: Box, b: Box) {
  const [pa, pb] = [corners(a), corners(b)];
  for (const poly of [pa, pb]) {
    for (let i = 0; i < 4; i++) {
      const [x1, y1] = poly[i]!, [x2, y2] = poly[(i + 1) % 4]!;
      const [nx, ny] = [y2 - y1, x1 - x2];
      const project = (p: (readonly [number, number])[]) => p.map(([x, y]) => x * nx + y * ny);
      const [qa, qb] = [project(pa), project(pb)];
      if (Math.max(...qa) <= Math.min(...qb) || Math.max(...qb) <= Math.min(...qa)) return false;
    }
  }
  return true;
}

describe("layoutCloud", () => {
  for (const width of [288, 343, 398, 528]) {
    for (const n of [4, 7, 13, 30, 60, 120, 200]) {
      it(`places ${n} words in ${width} px without overlap, inside the cloud, each once`, () => {
        const { boxes, missed, height } = run(n, width);
        expect([...boxes.map((b) => b.index), ...missed].sort((a, b) => a - b)).toEqual([...Array(n).keys()]);
        for (const b of boxes) {
          for (const [x, y] of corners(b)) {
            expect(x).toBeGreaterThanOrEqual(0);
            expect(x).toBeLessThanOrEqual(width);
            expect(y).toBeGreaterThanOrEqual(0);
            expect(y).toBeLessThanOrEqual(height);
          }
        }
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) expect(overlap(boxes[i]!, boxes[j]!)).toBe(false);
        if (n <= 60) expect(missed).toEqual([]);
      });
    }
  }

  it("uses rank for size and script for the typeface", () => {
    const { boxes } = run(30, 343);
    const box = (i: number) => boxes.find((b) => b.index === i)!;
    expect(box(1).font).toContain(KAI);
    expect(box(2).font).not.toContain(KAI);
    expect(Math.min(box(0).px, box(1).px, box(2).px)).toBeGreaterThan(Math.max(...boxes.filter((b) => b.index >= 20).map((b) => b.px)));
  });
});

describe("nearest", () => {
  const points = [{ x: 0, y: 0 }, { x: 10, y: -1 }, { x: 30, y: 0 }, { x: 2, y: 20 }, { x: -12, y: -2 }];

  it("moves to the closest point ahead, preferring the straight line", () => {
    expect(nearest(points, 0, [1, 0])).toBe(1);
    expect(nearest(points, 1, [1, 0])).toBe(2);
    expect(nearest(points, 0, [0, 1])).toBe(3);
    expect(nearest(points, 0, [-1, 0])).toBe(4);
  });

  it("stays put at the edge", () => {
    expect(nearest(points, 2, [1, 0])).toBe(-1);
  });
});
