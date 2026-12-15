import { readFileSync } from "node:fs";
import { Label } from "@lets-tag/shared";
import { z } from "zod/mini";
import { groupBy } from "../src/worker.ts";

const labels = z.array(z.pick(Label, { name: true, dir: true, tier: true })).check(z.refine((xs) => new Set(xs.map((x) => x.name)).size === xs.length));
const prediction = z.object({ labels, cardOnly: z.optional(labels) }).check(z.refine((x) => !x.labels.length || !x.cardOnly?.length));
const row = z.object({ uid: z.int(), period: z.int(), tids: z.array(z.int()).check(z.minLength(1)), gold: z.nullable(labels), a: prediction, b: prediction });
export type PairedRow = z.infer<typeof row>;

// An author can bridge threads across periods. Draw the entire connected component together.
function groups(rows: PairedRow[]) {
  const parent = new Map<number, number>();
  const owner = new Map<number, number>();
  function root(u: number) {
    while (parent.has(u)) u = parent.get(u)!;
    return u;
  }
  const seen = new Set<string>();
  for (const { uid, tids, period } of rows) {
    const key = uid + ":" + period;
    if (seen.has(key)) throw new Error("Duplicate author-period");
    seen.add(key);
    for (const tid of tids) {
      const a = root(uid);
      const b = root(owner.get(tid) ?? uid);
      if (a !== b) parent.set(Math.max(a, b), Math.min(a, b));
      owner.set(tid, uid);
    }
  }
  return [...groupBy(rows, (r) => root(r.uid)).values()];
}

const counts = () => ({
  authors: 0, labeled: 0, cardOnly: 0, judged: 0, correct: 0,
  support: 0, supportPredicted: 0, supportHits: 0, oppose: 0, opposePredicted: 0, opposeHits: 0,
  sure: 0, sureHits: 0, reversedSure: 0, unjudgedSure: 0,
});
type Counts = ReturnType<typeof counts>;

function count(rows: PairedRow[], side: "a" | "b") {
  const c = counts();
  const judged = new Set<number>(), correct = new Set<number>(), labeled = new Set<number>(), tentative = new Set<number>();
  for (const r of rows) {
    const { uid, gold } = r;
    if (r[side].labels.length) labeled.add(uid);
    if (r[side].cardOnly?.length) tentative.add(uid);
    if (gold) judged.add(uid);
    for (const g of gold ?? []) c[g.dir === 1 ? "support" : "oppose"]++;
    for (const p of r[side].labels) {
      if (gold === null) {
        if (p.tier === 2) c.unjudgedSure++;
        continue;
      }
      const target = gold.find((g) => g.name === p.name);
      const hit = target?.dir === p.dir;
      c[p.dir === 1 ? "supportPredicted" : "opposePredicted"]++;
      if (hit) {
        c[p.dir === 1 ? "supportHits" : "opposeHits"]++;
        correct.add(uid);
      }
      if (p.tier === 2) {
        c.sure++;
        if (hit && target.tier === 2) c.sureHits++;
        if (target && !hit) c.reversedSure++;
      }
    }
  }
  for (const uid of labeled) tentative.delete(uid);
  return { ...c, authors: new Set(rows.map((r) => r.uid)).size, labeled: labeled.size, cardOnly: tentative.size, judged: judged.size, correct: correct.size };
}

function metrics(c: Counts) {
  const supportF1 = 2 * c.supportHits / (c.support + c.supportPredicted);
  const opposeF1 = 2 * c.opposeHits / (c.oppose + c.opposePredicted);
  return {
    macroF1: (supportF1 + opposeF1) / 2,
    supportRecall: c.supportHits / c.support,
    opposeRecall: c.opposeHits / c.oppose,
    correctCoverage: c.correct / c.judged,
    coverage: c.labeled / c.authors,
    cardOnlyRate: c.cardOnly / c.authors,
    surePrecision: c.sureHits / c.sure,
  };
}

const fields = Object.keys(counts()) as (keyof Counts)[];
function add(to: Counts, from: Counts) {
  for (const key of fields) to[key] += from[key];
  return to;
}

const DRAWS = 10_000;
function interval(values: number[]): [number, number] | null {
  if (!values.length || !values.every(Number.isFinite)) return null;
  values.sort((a, b) => a - b);
  return [values[0.025 * DRAWS]!, values[0.975 * DRAWS]!];
}

function changes(rows: PairedRow[]) {
  let rescued = 0, regressed = 0, newReversedSure = 0, fixedSureErrors = 0, newSureErrors = 0;
  for (const { gold, a, b } of rows) {
    if (!gold) continue;
    for (const name of new Set([...gold, ...a.labels, ...b.labels].map((x) => x.name))) {
      const target = gold.find((x) => x.name === name);
      const expected = target?.dir;
      const before = a.labels.find((x) => x.name === name);
      const after = b.labels.find((x) => x.name === name);
      if (before?.dir !== expected && after?.dir === expected) rescued++;
      if (before?.dir === expected && after?.dir !== expected) regressed++;
      const oldSure = before?.tier === 2 ? before.dir : null;
      const newSure = after?.tier === 2 ? after.dir : null;
      if (oldSure === newSure) continue;
      if (oldSure && (oldSure !== expected || target?.tier !== 2)) fixedSureErrors++;
      if (newSure && (newSure !== expected || target?.tier !== 2)) newSureErrors++;
      if (expected && newSure && newSure !== expected) newReversedSure++;
    }
  }
  return { rescued, regressed, newReversedSure, fixedSureErrors, newSureErrors };
}

export function paired(rows: PairedRow[]) {
  if (!rows.length) throw new Error("Empty comparison");
  const blocks = groups(rows).map((rs) => ({ a: count(rs, "a"), b: count(rs, "b") }));
  const delta: Record<"macroF1" | "supportRecall" | "opposeRecall" | "correctCoverage", number[]> =
    { macroF1: [], supportRecall: [], opposeRecall: [], correctCoverage: [] };
  const precision: number[] = [];
  let seed = 1;
  if (blocks.length > 1) {
    for (let i = 0; i < DRAWS; i++) {
      const a = counts(), b = counts();
      for (let j = 0; j < blocks.length; j++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const block = blocks[Math.floor(seed / 2 ** 32 * blocks.length)]!;
        add(a, block.a);
        add(b, block.b);
      }
      const x = metrics(a), y = metrics(b);
      for (const k of Object.keys(delta) as (keyof typeof delta)[]) delta[k].push(y[k] - x[k]);
      precision.push(y.surePrecision);
    }
  }
  const summary = (side: "a" | "b") => {
    const c = blocks.reduce((total, block) => add(total, block[side]), counts());
    return { ...c, ...metrics(c) };
  };
  const b = summary("b");
  const sureGroups = blocks.filter((x) => x.b.sure).length;
  const delta95 = {
    macroF1: interval(delta.macroF1),
    supportRecall: interval(delta.supportRecall),
    opposeRecall: interval(delta.opposeRecall),
    correctCoverage: interval(delta.correctCoverage),
  };
  const surePrecision95 = b.unjudgedSure ? null : interval(precision);
  // A perfect bootstrap sample has no spread. Count one success per independent group.
  const perfectLower95 = !b.unjudgedSure && sureGroups && b.sureHits === b.sure ? 0.025 ** (1 / sureGroups) : null;
  const errors = changes(rows);
  function check() {
    if (errors.newReversedSure) return "fail";
    const { macroF1, supportRecall, opposeRecall, correctCoverage } = delta95;
    const lower = perfectLower95 ?? surePrecision95?.[0];
    if (lower === undefined || !macroF1 || !supportRecall || !opposeRecall || !correctCoverage) return "unverified";
    const worstLoss = Math.min(supportRecall[0], opposeRecall[0], correctCoverage[0]);
    return lower >= 0.95 && macroF1[0] > 0 && worstLoss >= -0.02 ? "pass" : "fail";
  }
  return {
    rows: rows.length, unjudged: rows.filter((r) => !r.gold).length, groups: blocks.length,
    a: summary("a"), b, ...errors, delta95, surePrecision95, perfectLower95, numericalChecks: check(),
  };
}

if (import.meta.main) {
  const rows = readFileSync(0, "utf8").trim().split("\n").map((line, i) => {
    try {
      return row.parse(JSON.parse(line));
    } catch {
      throw new Error("Invalid comparison at line " + (i + 1));
    }
  });
  console.log(JSON.stringify(paired(rows), null, 2));
}
