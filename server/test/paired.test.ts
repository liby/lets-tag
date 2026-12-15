import { expect, it } from "vitest";
import { paired, type PairedRow } from "../scripts/paired.ts";

const support = { name: "A", dir: 1, tier: 2 } as const;
const oppose = { name: "B", dir: -1, tier: 1 } as const;
const empty = { labels: [] };
const both = { labels: [support, oppose] };
const base: PairedRow = { uid: 1, period: 1, tids: [10], gold: both.labels, a: empty, b: both };

it("resamples connected authors and threads together, with one independent success per group for perfect precision", () => {
  const rows = [base, { ...base, uid: 2 }, { ...base, uid: 2, period: 2, tids: [20] }, { ...base, uid: 3, tids: [20] }];
  expect(paired(rows)).toMatchObject({ groups: 1, delta95: { macroF1: null }, surePrecision95: null });
  const result = paired([...rows, { ...base, uid: 4, tids: [30] }]);
  expect(result).toMatchObject({
    groups: 2, rescued: 10, b: { authors: 4, sure: 5, macroF1: 1 },
    delta95: { macroF1: [1, 1], supportRecall: [1, 1], opposeRecall: [1, 1], correctCoverage: [1, 1] },
    perfectLower95: Math.sqrt(0.025), numericalChecks: "fail",
  });
  expect(() => paired([base, base])).toThrow("Duplicate author-period");
});

it("keeps unknown and card-only authors in coverage without turning hints or unknowns into judgments", () => {
  const result = paired([
    { ...base, b: { labels: [], cardOnly: [oppose] } },
    { ...base, uid: 2, tids: [11], gold: null },
    { ...base, uid: 3, tids: [12], gold: [], a: both, b: empty },
  ]);
  expect(result).toMatchObject({
    unjudged: 1, rescued: 2, b: { judged: 2, correct: 0, coverage: 1 / 3, cardOnlyRate: 1 / 3, supportPredicted: 0, unjudgedSure: 1 },
    delta95: { supportRecall: null }, surePrecision95: null, perfectLower95: null, numericalChecks: "unverified",
  });
});

it("separates wrong strength from wrong direction and flags new reversals even when an old one is fixed", () => {
  const wrong = { labels: [{ ...support, dir: -1 as const }] };
  const result = paired([
    { ...base, a: both, b: wrong },
    { ...base, uid: 2, tids: [11], a: wrong, b: { labels: [support, { ...oppose, tier: 2 }] } },
  ]);
  expect(result).toMatchObject({
    rescued: 2, regressed: 2, newReversedSure: 1, fixedSureErrors: 1, newSureErrors: 2, perfectLower95: null,
    b: { supportRecall: 0.5, opposeRecall: 0.5, macroF1: (2 / 3 + 0.5) / 2, surePrecision: 1 / 3, reversedSure: 1 },
    delta95: { macroF1: [-1, 1] },
  });
});
