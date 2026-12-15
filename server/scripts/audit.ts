import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { DISPUTE_INSTALLS } from "@lets-tag/shared";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { aggregate, distinctReplies, MAX_AGE_SEC, RULE_VER, type AggregateInput, type ReplyRow } from "../src/aggregate.ts";
import { sideOf } from "../src/answers.ts";
import { loadQuorum, required, type Quorum } from "../src/config.ts";
import { close, connect, loggable, type Db } from "../src/db/client.ts";
import { disputedLabels, replyRows } from "../src/db/queries/cards.ts";
import { optedOutAmong } from "../src/db/queries/installs.ts";
import { reached } from "../src/db/queries/observations.ts";
import { userNames } from "../src/db/schema.ts";
import { Glossary, loadGlossaryData } from "../src/glossary.ts";
import { periodOf } from "../src/periods.ts";
import { hideDisputed } from "../src/table.ts";
import { groupBy } from "../src/worker.ts";
import { digest, pair } from "./compare.ts";
import type { PairedRow } from "./paired.ts";

const request = z.strictObject({
  uids: z.union([z.literal("all"), z.array(z.int().positive()).min(1)]),
  pairs: z.array(pair).min(1).optional(),
  changes: z.array(z.strictObject({ pid: z.int(), version: z.string(), key: z.string(), strength: z.number().min(0).max(1) })).default([]),
});
type Row = ReplyRow & { contentHash: string };
type Input = Omit<AggregateInput, "rows"> & { rows: Row[] };

export function snapshot(db: Db, quorum: Quorum, now: number, glossary: Glossary, uids: number[] | "all") {
  return db.transaction(async tx => {
    const selected = await replyRows(tx, quorum, now - MAX_AGE_SEC, glossary.version, uids === "all" ? undefined : uids);
    const ids = uids === "all" ? [...new Set(selected.map(r => r.uid))] : uids;
    const hidden = await optedOutAmong(tx, ids);
    const visible = ids.filter(uid => !hidden.has(uid));
    const names = await tx.select({ uid: userNames.uid, qualified: reached(userNames, quorum) })
      .from(userNames).where(inArray(userNames.uid, visible));
    const rows = selected.filter(r => !hidden.has(r.uid));
    const disputed = await disputedLabels(tx, DISPUTE_INSTALLS);
    return { rows, disputed, hidden, now, teamOf: (k: string) => glossary.teamOf(k),
      seen: new Set(names.map(n => n.uid)), qualified: new Set(names.filter(n => n.qualified).map(n => n.uid)) };
  }, { accessMode: "read only", isolationLevel: "repeatable read" });
}

// A new reading or override can change the baseline even when the winning post is identical.
export function version(row: Row) {
  return digest(row);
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

export function audit(input: Input, changes: z.infer<typeof request>["changes"]) {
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
      const periodCard = (rows: Row[]) => hideDisputed(aggregate({ ...input, rows })).get(uid) ?? { labels: [] };
      const pair: PairedRow = {
        uid, period, tids: [...new Set(records.map(r => r.tid))], gold: null,
        a: periodCard(unique),
        b: periodCard(unique.map(r => candidate.get(r.pid)!)),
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
  const byPid = new Map(input.rows.map(r => [r.pid, r]));
  const aRows = new Map<number, Row>();
  const changes = [];
  let directionChanges = 0;
  for (const { pid, contentHash, key, a, b } of pairs) {
    const row = byPid.get(pid);
    if (!row || row.contentHash !== contentHash || input.hidden.has(row.uid)) throw new Error("Missing or stale reply");
    const c = row.classification;
    if (a.direction !== b.direction) directionChanges++;
    if (!a.direction || a.direction !== b.direction || c?.strong?.[key] === undefined || sideOf(c.stances[key]) !== a.direction) continue;
    const base = aRows.get(pid) ?? structuredClone(row);
    base.classification!.strong![key] = a.strength;
    aRows.set(pid, base);
    changes.push({ pid, key, strength: b.strength });
  }
  const baseline = input.rows.map(row => aRows.get(row.pid) ?? row);
  const edits = changes.map(change => ({ ...change, version: version(aRows.get(change.pid)!) }));
  const stats = { targets: pairs.length, directionChanges, compared: edits.length };
  return { ...audit({ ...input, rows: baseline }, edits), stats };
}

if (import.meta.main) {
  const { uids, changes, pairs } = request.parse(JSON.parse(readFileSync(0, "utf8")));
  if (pairs && changes.length) throw new Error("Choose pairs or manual changes");
  const db = connect(required("DATABASE_URL"));
  try {
    const glossary = new Glossary(loadGlossaryData());
    const now = Math.floor(Date.now() / 1000);
    const data = await snapshot(db, loadQuorum(), now, glossary, uids);
    const run = pairs ? compare(data, pairs) : audit(data, changes);
    if ("stats" in run) console.error(JSON.stringify(run.stats));
    const { result, a, b, changed } = run;
    for (const r of result) console.log(JSON.stringify({ ...r, nameSeen: data.seen.has(r.uid), nameQualified: data.qualified.has(r.uid) }));
    console.error(JSON.stringify({ now, rules: RULE_VER, glossary: glossary.version, requested: uids === "all" ? "all" : new Set(uids).size, authors: a.size, recomputed: changed.size,
      cardsChanged: [...changed].filter(uid => !isDeepStrictEqual(a.get(uid), b.get(uid))).length }));
  } catch (e) {
    console.error(loggable(e));
    process.exitCode = 1;
  } finally {
    await close(db);
  }
}
