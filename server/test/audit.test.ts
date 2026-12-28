import { expect, it } from "vitest";
import { audit, compare, request, version } from "../scripts/audit.ts";
import { digest } from "../scripts/compare.ts";
import type { Slice } from "../src/slice.ts";
import { paired } from "../scripts/paired.ts";
import { replyAnswers } from "./fixtures.ts";

const now = Date.parse("2026-12-02") / 1000;
const candidates = [{ key: "p:a", name: "A" }, { key: "p:b", name: "B" }];
const scores = replyAnswers({ stances: [[0, 0.91], [0, 0.83]], strong: [0.7, 0.4] }, candidates.map(c => c.key));
const row = {
  uid: 1, pid: 10, tid: 20, postdate: now, contentHash: "v1", textHash: "text", hasImage: false,
  classification: { ...scores, candidates, strong: scores.strong!, imagesSeen: false, conflicts: [], unconfirmed: [] },
};
const slice: Slice = {
  kind: "reply", tid: row.tid, fid: 479, subject: "测试", subjectHash: "s", opExcerpt: null, opUids: [2], glossary: [], entities: {},
  floors: [{ pid: row.pid, uid: row.uid, ref: "F1", lou: 1, author: "A", quote: null, text: "测试", images: [],
    target: { pid: row.pid, contentHash: row.contentHash, termsHash: "t", candidates } }],
};
const input = { rows: [row], slices: new Map([[row.pid, slice]]), hidden: new Set<number>(), disputed: new Set<string>(), teamOf: (key: string) => key, now };
const change = { pid: row.pid, version: version(row), digest: digest(slice), key: "p:a", strength: 0.69 };
const base = { context: [digest(2)] as string[], digest: digest(slice), pid: row.pid, contentHash: row.contentHash, key: "p:a", a: { direction: -1, strength: 0.4 }, b: { direction: -1, strength: 0.8 } } as const;

it("replays a target's strength against the entire author history, including period fallback", () => {
  const old = { ...row, pid: 11, postdate: Date.parse("2026-10-15") / 1000, textHash: "old" };
  const other = { ...row, uid: 2, pid: 12 };
  const { result, changed } = audit({ ...input, rows: [row, old, other] }, [change]);
  expect(changed).toEqual(new Set([1]));
  expect(result[0]?.current?.a.labels[0]?.evidence).toEqual([10]);
  expect(result[0]?.current?.b.labels[0]?.evidence).toEqual([11]);
  expect(result[0]?.b.cardOnly?.map(l => l.name)).toEqual(["A"]);
  expect(audit(input, [{ ...change, strength: 0.7 }]).changed.size).toBe(0);
});

it("scores only labels visible to readers", () => {
  const { result } = audit({ ...input, disputed: new Set(["1\u0000A黑"]) }, [change]);
  expect(result[0]).toMatchObject({ a: { labels: [] }, b: { cardOnly: [] }, current: { a: { labels: [] }, b: { cardOnly: [] } } });
});

it("deduplicates before splitting by period, keeping unclassified periods for coverage", () => {
  const past = { ...row, pid: 11, postdate: Date.parse("2026-10-15") / 1000 };
  const { result } = audit({ ...input, rows: [row, past, { ...row, pid: 12, classification: null }] }, []);
  expect(result[0]).toMatchObject({ a: { labels: [] }, replies: [{ counted: false }, { classification: null }] });
});

it("rejects patches after edits or a new reading", () => {
  for (const next of [{ ...row, contentHash: "v2" }, { ...row, classification: { ...row.classification, imagesSeen: true } }])
    expect(() => audit({ ...input, rows: [next] }, [change])).toThrow("stale");
});

it("uses both fresh readings, leaving a direction change out of the strength comparison", () => {
  const readings = { comparison: { a: "s4", b: "s5", classifier: "test" }, uids: [1], pairs: [base, { ...base, key: "p:b", b: { direction: 1, strength: 1 } }] };
  const parsed = request.parse(readings);
  expect(() => request.parse({ ...readings, comparison: undefined })).toThrow();
  expect(() => request.parse({ ...readings, pairs: [{ ...base, digest: undefined }] })).toThrow();
  expect(() => request.parse({ ...readings, comparison: { a: "s5", b: "s4", classifier: "gpt-test@low" } })).toThrow();
  const run = compare(input, parsed.pairs!);
  expect(run.stats).toEqual({ targets: 2, directionChanges: 1, compared: 1 });
  expect(run.result[0]?.sampled).toEqual(["A"]);
  expect(run.a.get(1)?.labels).toEqual([]);
  expect(run.result[0]?.replies[0]?.candidateStrength).toEqual({ "p:a": 0.8, "p:b": 0.4 });
  expect(run.b.get(1)?.labels.map(l => l.name)).toEqual(["A"]);
  expect(() => compare(input, [{ ...base, contentHash: "edited" }])).toThrow("stale");
});

it("rejects unverifiable context even for targets that would not be scored", () => {
  expect(() => request.parse({ uids: [1], changes: [{ ...change, digest: undefined }] })).toThrow();
  expect(() => audit(input, [{ ...change, digest: digest({ ...slice, subject: "变了" }) }])).toThrow("stale comparison context");
  const skipped = { ...base, b: { ...base.b, direction: 1 as const } };
  expect(() => compare({ ...input, slices: new Map() }, [skipped])).toThrow("stale comparison context");
  expect(() => compare(input, [{ ...skipped, context: [] }])).toThrow("stale comparison context");
  expect(() => compare(input, [{ ...skipped, digest: digest({ ...slice, subject: "变了" }) }])).toThrow("stale comparison context");
});

it("keeps other authors, periods and targets in the replay but out of the paired score", () => {
  const old = { ...row, pid: 11, postdate: Date.parse("2026-10-15") / 1000, textHash: "old" };
  const other = { ...row, pid: 12, uid: 2, tid: 21 };
  const extra = { ...row, pid: 13, tid: 22, textHash: "extra", classification: { ...row.classification, strong: { "p:a": 0, "p:b": 1 } } };
  const { result } = compare({ ...input, rows: [row, old, other, extra] }, [{ ...base, a: base.b }]);
  expect(result.map(r => r.sampled)).toEqual([["A"], [], []]);
  expect(result[0]!.a.labels.map(l => l.name)).toContain("B");
  const score = paired(result.map(r => ({ ...r, gold: r.b.labels })));
  expect(score).toMatchObject({ rows: 1, controls: 2, groups: 1, b: { sure: 1, oppose: 1 }, numericalChecks: "unverified" });
});

it("does not count a pasted, capped or contradicted strength as an independent prediction", () => {
  const first = { ...row, pid: 8 };
  const second = { ...row, pid: 9, textHash: "second" };
  const opposite = { ...second, classification: { ...row.classification, stances: replyAnswers({ stances: [[1, 0]] }, ["p:a"]).stances } };
  for (const history of [[first], [{ ...first, textHash: "first" }, second], [opposite]]) {
    const { result } = compare({ ...input, rows: [row, ...history] }, [base]);
    expect(paired(result)).toMatchObject({ rows: 0, groups: 0, numericalChecks: "unverified" });
  }
});

it("refuses repeated reply targets before an edit or pair can overwrite another", () => {
  expect(() => audit(input, [change, { ...change, strength: 1 }])).toThrow("Duplicate");
  expect(() => compare(input, [base, { ...base, b: base.a }])).toThrow("Duplicate");
});
