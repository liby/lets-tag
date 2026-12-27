import { readFileSync } from "node:fs";
import { Label } from "@lets-tag/shared";
import { z } from "zod/mini";
import { loggable } from "../src/db/client.ts";
import { groupBy } from "../src/worker.ts";
import { readAudit } from "./audit.ts";
import { comparison, context, digest } from "./compare.ts";

const labels = z.array(z.pick(Label, { name: true, dir: true, tier: true })).check(z.refine((xs) => new Set(xs.map((x) => x.name)).size === xs.length));
const prediction = z.object({ labels, cardOnly: z.optional(labels) }).check(z.refine((x) => !x.labels.length || !x.cardOnly?.length));
const row = z.object({
  uid: z.int(), period: z.int(), tids: z.array(z.int()).check(z.minLength(1)), gold: z.nullable(labels),
  context, readingsDigest: z.optional(z.string().check(z.length(64))),
  sampled: z.optional(z.array(z.string()).check(z.refine(names => new Set(names).size === names.length))),
  comparison: z.optional(comparison), a: prediction, b: prediction,
});
export type PairedRow = z.infer<typeof row>;

function cohort(input: PairedRow[]) {
  const seen = new Set<string>();
  const rows: PairedRow[] = [];
  for (const r of input) {
    const key = r.uid + ":" + r.period;
    if (seen.has(key)) throw new Error("Duplicate author-period");
    seen.add(key);
    const names = r.sampled;
    if (!names) {
      rows.push(r);
      continue;
    }
    if (!names.length) continue;
    const included = (label: { name: string }) => names.includes(label.name);
    const select = (p: PairedRow["a"]) => ({ labels: p.labels.filter(included), cardOnly: p.cardOnly?.filter(included) });
    rows.push({ ...r, a: select(r.a), b: select(r.b), gold: r.gold?.filter(included) ?? null });
  }
  return rows;
}

// Even a control period can link two samples. Only scored rows enter the draws.
function groups(input: PairedRow[], scored: PairedRow[]) {
  const parent = new Map<number, number>();
  const owner = new Map<number | string, number>();
  function root(u: number) {
    while (parent.has(u)) u = parent.get(u)!;
    return u;
  }
  for (const { uid, tids, context = [] } of input) {
    for (const link of [...tids, digest(uid), ...context]) {
      const a = root(uid);
      const b = root(owner.get(link) ?? uid);
      if (a !== b) parent.set(Math.max(a, b), Math.min(a, b));
      owner.set(link, uid);
    }
  }
  return [...groupBy(scored, (r) => root(r.uid)).values()];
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

// Avoid millions of dynamic property lookups in the bootstrap loop.
function add(to: Counts, from: Counts) {
  to.authors += from.authors;
  to.labeled += from.labeled;
  to.cardOnly += from.cardOnly;
  to.judged += from.judged;
  to.correct += from.correct;
  to.support += from.support;
  to.supportPredicted += from.supportPredicted;
  to.supportHits += from.supportHits;
  to.oppose += from.oppose;
  to.opposePredicted += from.opposePredicted;
  to.opposeHits += from.opposeHits;
  to.sure += from.sure;
  to.sureHits += from.sureHits;
  to.reversedSure += from.reversedSure;
  to.unjudgedSure += from.unjudgedSure;
  return to;
}

const DRAWS = 10_000;
function interval(values: number[]): [number, number] | null {
  if (!values.length || !values.every(Number.isFinite)) return null;
  values.sort((a, b) => a - b);
  return [values[0.025 * DRAWS]!, values[0.975 * DRAWS]!];
}

// Exact binomial test of the 95% lower bound at the required clean-group rate.
// Sum P(0..errors) in log steps so a tiny P(0) cannot zero the whole tail.
const MIN_PRECISION = 0.95;
function cleanGroupTail(n: number, errors: number) {
  let logP = n * Math.log(MIN_PRECISION);
  let tail = Math.exp(logP);
  for (let i = 1; i <= errors; i++) {
    logP += Math.log((n - i + 1) / i * (1 - MIN_PRECISION) / MIN_PRECISION);
    tail += Math.exp(logP);
  }
  return Math.min(tail, 1);
}

function changes(rows: PairedRow[]) {
  let rescued = 0, regressed = 0, newReversedSure = 0, fixedSureErrors = 0, newSureErrors = 0;
  let recoveredMisses = 0, newMisses = 0, removedFalsePositives = 0, newFalsePositives = 0;
  for (const { gold, a, b } of rows) {
    if (!gold) continue;
    for (const name of new Set([...gold, ...a.labels, ...b.labels].map((x) => x.name))) {
      const target = gold.find((x) => x.name === name);
      const expected = target?.dir;
      const before = a.labels.find((x) => x.name === name);
      const after = b.labels.find((x) => x.name === name);
      if (before?.dir !== after?.dir) {
        if (after?.dir === expected) rescued++;
        if (before?.dir === expected) regressed++;
        if (before && before.dir !== expected) removedFalsePositives++;
        if (after && after.dir !== expected) newFalsePositives++;
        if (expected && after?.dir === expected) recoveredMisses++;
        if (expected && before?.dir === expected) newMisses++;
      }
      const oldSure = before?.tier === 2 ? before.dir : null;
      const newSure = after?.tier === 2 ? after.dir : null;
      if (oldSure === newSure) continue;
      if (oldSure && (oldSure !== expected || target?.tier !== 2)) fixedSureErrors++;
      if (newSure && (newSure !== expected || target?.tier !== 2)) newSureErrors++;
      if (expected && newSure && newSure !== expected) newReversedSure++;
    }
  }
  return { rescued, regressed, recoveredMisses, newMisses, removedFalsePositives, newFalsePositives, newReversedSure, fixedSureErrors, newSureErrors };
}

export function paired(input: PairedRow[]) {
  if (!input.length) throw new Error("Empty comparison");
  const { comparison, sampled } = input[0]!;
  if (input.some(r => r.comparison?.classifier !== comparison?.classifier || !!r.sampled !== !!sampled)) throw new Error("Mixed comparisons");
  if (comparison && !sampled) throw new Error("Missing sampled targets. Replay the readings.");
  const rows = cohort(input);
  const blocks = groups(input, rows).map((rs) => ({ a: count(rs, "a"), b: count(rs, "b") }));
  const delta: Record<"macroF1" | "supportRecall" | "opposeRecall" | "correctCoverage", number[]> =
    { macroF1: [], supportRecall: [], opposeRecall: [], correctCoverage: [] };
  const precision: number[] = [];
  let seed = 1;
  if (blocks.length > 1) {
    const fields = Object.keys(delta) as (keyof typeof delta)[];
    for (let i = 0; i < DRAWS; i++) {
      const a = counts(), b = counts();
      for (let j = 0; j < blocks.length; j++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const block = blocks[Math.floor(seed / 2 ** 32 * blocks.length)]!;
        add(a, block.a);
        add(b, block.b);
      }
      const x = metrics(a), y = metrics(b);
      for (const k of fields) delta[k].push(y[k] - x[k]);
      precision.push(y.surePrecision);
    }
  }
  const summary = (side: "a" | "b") => {
    const c = blocks.reduce((total, block) => add(total, block[side]), counts());
    return { ...c, ...metrics(c) };
  };
  const b = summary("b");
  const sureGroups = blocks.filter(({ b }) => b.sure);
  const failedGroups = sureGroups.filter(({ b }) => b.sureHits !== b.sure).length;
  const delta95 = {
    macroF1: interval(delta.macroF1),
    supportRecall: interval(delta.supportRecall),
    opposeRecall: interval(delta.opposeRecall),
    correctCoverage: interval(delta.correctCoverage),
  };
  const surePrecision95 = b.unjudgedSure ? null : interval(precision);
  const groupTail = b.unjudgedSure || !sureGroups.length ? null : cleanGroupTail(sureGroups.length, failedGroups);
  const perfectLower95 = groupTail !== null && !failedGroups ? 0.025 ** (1 / sureGroups.length) : null;
  const errors = changes(rows);
  function check() {
    if (errors.newReversedSure) return "fail";
    const { macroF1, supportRecall, opposeRecall, correctCoverage } = delta95;
    if (!surePrecision95 || groupTail === null || !macroF1 || !supportRecall || !opposeRecall || !correctCoverage) return "unverified";
    const worstLoss = Math.min(supportRecall[0], opposeRecall[0], correctCoverage[0]);
    return groupTail <= 0.025 && surePrecision95[0] >= MIN_PRECISION && macroF1[0] > 0 && worstLoss >= -0.02 ? "pass" : "fail";
  }
  return {
    comparison, rows: rows.length, controls: input.length - rows.length, unjudged: rows.filter((r) => !r.gold).length, groups: blocks.length,
    a: summary("a"), b, ...errors, delta95, surePrecision95, perfectLower95,
    sureGroups: sureGroups.length, failedGroups, groupTail, numericalChecks: check(),
  };
}

if (import.meta.main) {
  let fromAudit = false;
  const rows = readFileSync(0, "utf8").trim().split("\n").map((line, i) => {
    try {
      const source = JSON.parse(line);
      const parsed = row.parse(source);
      if (parsed.readingsDigest || parsed.comparison || parsed.context || parsed.sampled || "current" in source || "replies" in source) fromAudit = true;
      return parsed;
    } catch {
      throw new Error("Invalid comparison at line " + (i + 1));
    }
  });
  try {
    // Only standalone manual predictions have no audit to replay. Check controls too, since they link groups.
    const file = process.argv[2];
    if (fromAudit || file) {
      if (!file) throw new Error("Supply the original audit request to verify the comparison before scoring.");
      const fresh = await readAudit(readFileSync(file, "utf8"));
      const expected = new Map(fresh.rows.map(r => [r.uid + ":" + r.period, row.parse(r)]));
      if (!fresh.rows[0]?.readingsDigest || rows.length !== expected.size || rows.some(r =>
        JSON.stringify({ ...r, gold: null }) !== JSON.stringify(expected.get(r.uid + ":" + r.period))))
        throw new Error("Changed comparison. Repeat the audit before scoring.");
    }
    console.log(JSON.stringify(paired(rows), null, 2));
  } catch (e) {
    console.error(loggable(e));
    process.exitCode = 1;
  }
}
