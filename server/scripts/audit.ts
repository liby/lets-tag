import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { aggregate, distinctReplies, MAX_AGE_SEC, RULE_VER, type AggregateInput, type ReplyRow } from "../src/aggregate.ts";
import { sideOf } from "../src/answers.ts";
import { loadQuorum, required } from "../src/config.ts";
import { close, connect, loggable } from "../src/db/client.ts";
import { auditSnapshot } from "../src/db/queries/cards.ts";
import { Glossary, loadGlossaryData } from "../src/glossary.ts";
import { periodOf } from "../src/periods.ts";
import { authorsKnown, type Slice } from "../src/slice.ts";
import { hideDisputed } from "../src/table.ts";
import { groupBy } from "../src/worker.ts";
import { comparison, contextOf, digest, eligible, pair } from "./compare.ts";
import type { PairedRow } from "./paired.ts";

export const request = z.strictObject({
  uids: z.union([z.literal("all"), z.array(z.int().positive()).min(1).refine(ids => new Set(ids).size === ids.length)]),
  comparison: comparison.optional(),
  pairs: z.array(pair).min(1).optional(),
  changes: z.array(z.strictObject({ pid: z.int(), version: z.string(), digest: z.string().length(64), key: z.string(), strength: z.number().min(0).max(1) })).default([]),
}).refine(r => r.pairs ? !!r.comparison && !r.changes.length : !r.comparison, "Choose pairs or manual changes");
type Row = ReplyRow & { contentHash: string };
type Input = Omit<AggregateInput, "rows"> & { rows: Row[]; slices: Map<number, Slice> };

// A new reading or override can change the baseline even when the winning post is identical.
export function version(row: Row) {
  return digest(row);
}

const targetId = (pid: number, key: string) => pid + ":" + key;

function distinctTargets(items: { pid: number; key: string }[]) {
  const ids = new Set(items.map(({ pid, key }) => targetId(pid, key)));
  if (ids.size !== items.length) throw new Error("Duplicate reply target");
  return ids;
}

function replay(input: Input, changes: z.infer<typeof request>["changes"]) {
  const byPid = new Map(input.rows.map(r => [r.pid, r]));
  const updated = new Map<number, Row>();
  for (const { pid, version: expected, key, strength } of changes) {
    const row = byPid.get(pid);
    if (!row || input.hidden.has(row.uid) || version(row) !== expected || row.classification?.strong?.[key] === undefined)
      throw new Error("Missing or stale strength score. Refresh the audit.");
    const next = updated.get(pid) ?? structuredClone(row);
    next.classification!.strong![key] = strength;
    updated.set(pid, next);
  }
  const changed = new Set([...updated.values()].filter(r => !isDeepStrictEqual(r, byPid.get(r.pid))).map(r => r.uid));
  const rows = input.rows.map(r => updated.get(r.pid) ?? r);
  const a = hideDisputed(aggregate(input));
  const b = new Map(a);
  for (const [uid, card] of hideDisputed(aggregate({ ...input, rows: rows.filter(r => changed.has(r.uid)) }))) b.set(uid, card);
  if (!isDeepStrictEqual(b, hideDisputed(aggregate({ ...input, rows })))) throw new Error("Incremental and full cards differ");
  return { a, b, rows, changed };
}

function verifiedSlice(input: Input, row: Row | undefined, target: { pid: number; digest: string; key: string }) {
  const slice = input.slices.get(target.pid);
  const floor = slice?.floors.find(f => f.target?.pid === target.pid);
  if (!row || !slice || !authorsKnown(slice) || digest(slice) !== target.digest || floor?.uid !== row.uid ||
      floor.target?.contentHash !== row.contentHash || !floor.target.candidates.some(c => c.key === target.key))
    throw new Error("Missing or stale comparison context. Discard this sample.");
  return slice;
}

export function audit(input: Input, changes: z.infer<typeof request>["changes"]) {
  const byPid = new Map(input.rows.map(r => [r.pid, r]));
  const links = changes.map(change => {
    const row = byPid.get(change.pid)!;
    const slice = verifiedSlice(input, row, change);
    return { pid: change.pid, context: contextOf(slice, row.uid) };
  });
  return report(input, changes, links, false);
}

function report(input: Input, changes: z.infer<typeof request>["changes"], links: { pid: number; context: string[] }[], paired: boolean) {
  const targets = distinctTargets(changes);
  const byReply = groupBy(links, p => p.pid);
  const { a, b, rows, changed } = replay(input, changes);
  const byUser = groupBy(input.rows, r => r.uid);
  const candidate = new Map(rows.map(r => [r.pid, r]));
  const result = [];
  for (const [uid, history] of byUser) {
    if (!a.has(uid)) continue;
    const counted = new Set(distinctReplies(history));
    const periods = groupBy(history, r => periodOf(r.postdate));
    const latest = Math.max(...periods.keys());
    for (const [period, records] of periods) {
      const unique = records.filter(r => counted.has(r));
      const sampled = new Set<string>();
      // Strength cannot affect which replies score. Trace them once, even when A and B agree.
      const onScored = (pid: number, key: string, name: string) => {
        if (targets.has(targetId(pid, key))) sampled.add(name);
      };
      const periodCard = (rows: Row[], trace?: typeof onScored) => hideDisputed(aggregate({ ...input, rows }, trace)).get(uid) ?? { labels: [] };
      const before = periodCard(unique, paired ? onScored : undefined);
      const authors = new Set(records.flatMap(r => byReply.get(r.pid) ?? []).flatMap(p => p.context));
      const pair: PairedRow = {
        uid, period, tids: [...new Set(records.map(r => r.tid))], gold: null,
        context: authors.size ? [...authors] : undefined,
        a: before,
        b: periodCard(unique.map(r => candidate.get(r.pid)!)),
        sampled: paired ? [...sampled] : undefined,
      };
      const current = period === latest ? { a: a.get(uid)!, b: b.get(uid)! } : undefined;
      const replies = records.map(r => ({
        pid: r.pid, tid: r.tid, version: version(r), counted: counted.has(r), hasImage: r.hasImage, classification: r.classification,
        candidateStrength: candidate.get(r.pid) !== r ? candidate.get(r.pid)!.classification!.strong : undefined,
      }));
      result.push({ ...pair, current, replies });
    }
  }
  return { result, a, b, changed };
}

export function compare(input: Input, pairs: z.infer<typeof pair>[]) {
  distinctTargets(pairs);
  const byPid = new Map(input.rows.map(r => [r.pid, r]));
  const aRows = new Map<number, Row>();
  const changes = [];
  let directionChanges = 0;
  for (const target of pairs) {
    const { pid, contentHash, context, key, a, b } = target;
    const row = byPid.get(pid);
    if (!row || row.contentHash !== contentHash || input.hidden.has(row.uid)) throw new Error("Missing or stale reply");
    const slice = verifiedSlice(input, row, target);
    if (!eligible(slice) || !isDeepStrictEqual(context, contextOf(slice, row.uid)))
      throw new Error("Missing or stale comparison context. Discard this sample.");
    const c = row.classification;
    if (a.direction !== b.direction) directionChanges++;
    if (!a.direction || a.direction !== b.direction || c?.strong?.[key] === undefined || sideOf(c.stances[key]) !== a.direction ||
        (row.hasImage && !c.imagesSeen)) continue;
    const base = aRows.get(pid) ?? structuredClone(row);
    base.classification!.strong![key] = a.strength;
    aRows.set(pid, base);
    changes.push({ pid, key, digest: target.digest, strength: b.strength });
  }
  const baseline = input.rows.map(row => aRows.get(row.pid) ?? row);
  const edits = changes.map(change => ({ ...change, version: version(aRows.get(change.pid)!) }));
  const stats = { targets: pairs.length, directionChanges, compared: edits.length };
  return { ...report({ ...input, rows: baseline }, edits, pairs, true), stats };
}

/** Rebuild both the cards and the single-target inputs in one read-only snapshot. */
export async function readAudit(source: string) {
  const { uids, changes, pairs, comparison } = request.parse(JSON.parse(source));
  const db = connect(required("DATABASE_URL"));
  try {
    const glossary = new Glossary(loadGlossaryData());
    const now = Math.floor(Date.now() / 1000);
    const targets = pairs ?? changes;
    const sample = targets.length ? { glossary, pids: new Set(targets.map(p => p.pid)) } : undefined;
    const data = await auditSnapshot(db, loadQuorum(), now - MAX_AGE_SEC, glossary.version, uids, sample);
    const input = { ...data, now, teamOf: (key: string) => glossary.teamOf(key) };
    const run = pairs ? compare(input, pairs) : audit(input, changes);
    const { result, a, b, changed } = run;
    // Two studies can produce identical labels from different inputs.
    const readingsDigest = targets.length ? digest(targets) : undefined;
    return {
      rows: result.map(r => ({ ...r, comparison, readingsDigest, nameSeen: data.seen.has(r.uid), nameQualified: data.qualified.has(r.uid) })),
      stats: "stats" in run ? run.stats : undefined,
      summary: { now, rules: RULE_VER, glossary: glossary.version, requested: uids === "all" ? "all" : uids.length, authors: a.size, recomputed: changed.size,
        cardsChanged: [...changed].filter(uid => !isDeepStrictEqual(a.get(uid), b.get(uid))).length },
    };
  } finally {
    await close(db);
  }
}

if (import.meta.main) {
  try {
    const { rows, stats, summary } = await readAudit(readFileSync(0, "utf8"));
    if (stats) console.error(JSON.stringify(stats));
    for (const r of rows) console.log(JSON.stringify(r));
    console.error(JSON.stringify(summary));
  } catch (e) {
    console.error(loggable(e));
    process.exitCode = 1;
  }
}
