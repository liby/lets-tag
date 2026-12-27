import { expect, it } from "vitest";
import { paired, type PairedRow } from "../scripts/paired.ts";

const support = { name: "A", dir: 1, tier: 2 } as const;
const oppose = { name: "B", dir: -1, tier: 1 } as const;
const empty = { labels: [] };
const both = { labels: [support, oppose] };
const base: PairedRow = { uid: 1, period: 1, tids: [10], gold: both.labels, a: empty, b: both };

it("keeps a single comparison separate from historical or differently classified rows", () => {
  const comparison = { a: "s4", b: "s5", classifier: "gpt-test@low" } as const;
  const tagged = { ...base, comparison, sampled: ["A", "B"] };
  expect(paired([tagged]).comparison).toEqual(comparison);
  expect(() => paired([{ ...base, comparison }])).toThrow("Missing sampled targets");
  expect(() => paired([tagged, { ...base, uid: 2 }])).toThrow("Mixed comparisons");
  expect(() => paired([tagged, { ...base, uid: 2, comparison: { ...comparison, classifier: "gpt-test@medium" } }])).toThrow("Mixed comparisons");
});

it("distinguishes recovering a miss and losing a hit from replacing one false positive with another", () => {
  const a = { labels: [{ ...support, tier: 1 as const }] };
  const b = { labels: [oppose] };
  expect(paired([{ ...base, a, b }])).toMatchObject({ recoveredMisses: 1, newMisses: 1, removedFalsePositives: 0, newFalsePositives: 0 });
  expect(paired([{ ...base, gold: [], a, b }])).toMatchObject({ recoveredMisses: 0, newMisses: 0, removedFalsePositives: 1, newFalsePositives: 1 });
});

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

it("uses control periods to connect samples without drawing or scoring controls", () => {
  const sampled = { ...base, sampled: ["A", "B"] };
  const bridge = { ...base, period: 2, tids: [20], sampled: [] };
  const isolated = { ...base, uid: 3, tids: [30], sampled: [], gold: null };
  const result = paired([sampled, { ...sampled, uid: 2, tids: [20] }, bridge, isolated]);
  expect(result).toMatchObject({
    rows: 2, controls: 2, groups: 1, sureGroups: 1, rescued: 4, unjudged: 0,
    b: { authors: 2, sure: 2 }, delta95: { macroF1: null }, surePrecision95: null,
  });
});

it("cannot rescue a small sample by downgrading one of two sure labels per author", () => {
  const labels = [support, { ...oppose, tier: 2 as const }];
  const rows = Array.from({ length: 48 }, (_, uid) => ({ ...base, uid, tids: [uid], b: { labels }, gold: labels }));
  expect(paired(rows)).toMatchObject({ sureGroups: 48, failedGroups: 0, numericalChecks: "fail" });
  const result = paired([{ ...rows[0]!, gold: both.labels }, ...rows.slice(1)]);
  expect(result).toMatchObject({ b: { sure: 96, sureHits: 95 }, sureGroups: 48, failedGroups: 1, numericalChecks: "fail" });
  expect(result.surePrecision95![0]).toBeGreaterThan(0.95);
});

it("requires enough independent clean groups and enough correct labels even with uneven groups", () => {
  const rows = Array.from({ length: 110 }, (_, uid) => ({ ...base, uid, tids: [uid] }));
  expect(paired(rows.slice(0, 72)).numericalChecks).toBe("pass");
  const error = { ...rows[0]!, gold: [{ ...support, tier: 1 as const }, oppose] };
  const one = [error, ...rows.slice(1)];
  expect(paired(one.slice(0, 109)).numericalChecks).toBe("fail");
  expect(paired(one)).toMatchObject({ failedGroups: 1, numericalChecks: "pass" });
  const cluster = Array.from({ length: 10 }, (_, i) => ({ ...error, uid: i + 111 }));
  const result = paired([...one, ...cluster]);
  expect(result).toMatchObject({ sureGroups: 110, failedGroups: 1, numericalChecks: "fail" });
  expect(result.surePrecision95![0]).toBeLessThan(0.95);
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
