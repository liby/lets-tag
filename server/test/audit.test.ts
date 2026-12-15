import { expect, it } from "vitest";
import { audit, compare, version } from "../scripts/audit.ts";
import { replyAnswers } from "./fixtures.ts";

const now = Date.parse("2026-12-02") / 1000;
const candidates = [{ key: "p:a", name: "A" }, { key: "p:b", name: "B" }];
const scores = replyAnswers({ stances: [[0, 0.91], [0, 0.83]], strong: [0.7, 0.4] }, candidates.map(c => c.key));
const row = {
  uid: 1, pid: 10, tid: 20, postdate: now, contentHash: "v1", textHash: "text", hasImage: false,
  classification: { ...scores, candidates, strong: scores.strong!, imagesSeen: false, conflicts: [], unconfirmed: [] },
};
const input = { rows: [row], hidden: new Set<number>(), disputed: new Set<string>(), teamOf: (key: string) => key, now };
const change = { pid: row.pid, version: version(row), key: "p:a", strength: 0.69 };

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
  const base = { pid: row.pid, contentHash: row.contentHash, key: "p:a", a: { direction: -1, strength: 0.4 }, b: { direction: -1, strength: 0.8 } } as const;
  const run = compare(input, [base, { ...base, key: "p:b", b: { direction: 1, strength: 1 } }]);
  expect(run.stats).toEqual({ targets: 2, directionChanges: 1, compared: 1 });
  expect(run.a.get(1)?.labels).toEqual([]);
  expect(run.result[0]?.replies[0]?.candidateStrength).toEqual({ "p:a": 0.8, "p:b": 0.4 });
  expect(run.b.get(1)?.labels.map(l => l.name)).toEqual(["A"]);
  expect(() => compare(input, [{ ...base, contentHash: "edited" }])).toThrow("stale");
});
