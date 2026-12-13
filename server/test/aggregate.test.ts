import { describe, expect, it } from "vitest";
import { aggregate, tier, wilsonLower, type ReplyRow } from "../src/aggregate.ts";
import { effective, type StoredClassification } from "../src/answers.ts";
import type { Candidate } from "../src/glossary.ts";
import { periodLookup, periodOf } from "../src/periods.ts";
import { replyAnswers, type AnswerSpec } from "./fixtures.ts";

const at = (iso: string) => Date.parse(`${iso}T12:00:00+08:00`) / 1000;
const NOW = at("2026-12-05");
const BLG: Candidate = { key: "t:blg", name: "BLG" };
const TES: Candidate = { key: "t:tes", name: "TES" };
const WEI: Candidate = { key: "p:wei", name: "Wei" };
const FAN: AnswerSpec = { stances: [[1, 0]] };
const ATTACK = { argue: 0.2, attack: 0.7, troll: 0.1 };
const REASONED: AnswerSpec = { stances: [[0.5, 0]], purpose: { argue: 0.8, troll: 0.2 } };
const MOCKING: AnswerSpec = { stances: [[0, 0.3]], purpose: { troll: 0.7, argue: 0.3 }, sarcasm: 0.8 };

let nextPid = 1;
function reply(uid: number, tid: number, date: string, candidates: Candidate[], spec: AnswerSpec): ReplyRow {
  const pid = nextPid++;
  const answers = replyAnswers(spec, candidates.map((c) => c.key));
  return {
    pid,
    tid,
    uid,
    postdate: at(date),
    textHash: `text${pid}`,
    hasImage: false,
    classification: {
      candidates,
      ...answers,
      strong: answers.strong ?? null,
      imagesSeen: false,
      conflicts: [],
      unconfirmed: [],
    },
  };
}

/** `n` replies spread over `threads` threads, all with the same answers. */
function spread(uid: number, n: number, threads: number, date: string, candidates: Candidate[], spec: AnswerSpec, tid0 = 1): ReplyRow[] {
  return Array.from({ length: n }, (_, i) => reply(uid, tid0 + (i % threads), date, candidates, spec));
}

const SUCCESSORS: Record<string, string> = { "t:sn": "t:wbg" };
const run = (rows: ReplyRow[], disputed: string[] = []) =>
  aggregate({ rows, now: NOW, disputed: new Set(disputed), hidden: new Set(), teamOf: (k) => SUCCESSORS[k] ?? k });
const labels = (rows: ReplyRow[]) => run(rows).get(1)!.labels;

describe("tier", () => {
  it("needs the Wilson lower bound, soft count and threads of its tier", () => {
    expect(wilsonLower(1, 8)).toBeCloseTo(0.83, 2);
    expect(tier(1, 5, 3)).toBe("high");
    expect(tier(1, 5, 2)).toBe("mid");
    expect(tier(1, 5, 1)).toBeNull();
    expect(tier(1, 4.9, 2)).toBeNull();
    expect(tier(0.7, 20, 5)).toBeNull(); // lower bound below 0.6
  });
});

describe("periods", () => {
  const calendar = { periods: [{ name: "甲", start: "2030-01-07" }, { name: "乙", start: "2030-03-04" }], end: "2030-06-03" };

  it("maps a date to the period it falls in, and dates outside the calendar to a per-year catch-all", () => {
    const of = periodLookup(calendar);
    const [first, firstEnd, second, secondEnd, after, before] = ["2030-01-07", "2030-03-03", "2030-03-04", "2030-06-02", "2030-06-03", "2029-12-31"].map((d) => of(at(d)));
    expect([firstEnd, secondEnd]).toEqual([first, second]);
    const keys = [before, first, second, after];
    expect(keys).toEqual([...keys].sort((a, b) => a! - b!));
    expect(new Set(keys).size).toBe(4);
  });

  it("rejects an invalid date and dates out of order", () => {
    expect(() => periodLookup({ ...calendar, end: "2030-02-30" })).toThrow(/invalid date/);
    expect(() => periodLookup({ ...calendar, end: "2030-03-04" })).toThrow(/out of order/);
    expect(() => periodLookup({ ...calendar, periods: [...calendar.periods].reverse() })).toThrow(/out of order/);
  });
});

describe("labels", () => {
  it("labels a consistent supporter high and an opposer of another entity alongside", () => {
    const rows = spread(1, 9, 5, "2026-10-20", [BLG, TES], { stances: [[1, 0], [0, 1]] });
    expect(labels(rows).map((l) => [l.name, l.dir, l.tier, l.n])).toEqual([
      ["BLG", 1, 2, 9],
      ["TES", -1, 2, 9],
    ]);
  });

  it("uses soft counts: confident-but-not-certain replies can fall short of high", () => {
    const rows = [...spread(1, 7, 4, "2026-10-20", [BLG], { stances: [[0.65, 0.05]] }), reply(1, 9, "2026-10-20", [BLG], { stances: [[0.75, 0]] })];
    expect(labels(rows).map((l) => l.tier)).toEqual([1]);
  });

  it("caps each thread at 2 replies per entity, so one long argument makes no label", () => {
    const card = run(spread(1, 29, 1, "2026-10-20", [WEI], { stances: [[0.75, 0]] })).get(1)!;
    expect(card.labels).toEqual([]);
    expect(card.activity.replies).toBe(29);
  });

  it("labels 疑似 (mid) from two replies at p ≥ 0.7 in two threads, unless one at p ≥ 0.7 goes the other way", () => {
    const two = spread(1, 2, 2, "2026-10-20", [BLG], { stances: [[0, 0.95]] });
    expect(labels(two).map((l) => [l.name, l.dir, l.tier, l.n])).toEqual([["BLG", -1, 1, 2]]);
    expect(labels(spread(1, 2, 1, "2026-10-20", [BLG], { stances: [[0, 0.95]] }))).toEqual([]);
    expect(labels(spread(1, 2, 2, "2026-10-20", [BLG], { stances: [[0, 0.75]] })).map((l) => l.tier)).toEqual([1]);
    expect(labels(spread(1, 2, 2, "2026-10-20", [BLG], { stances: [[0, 0.69]] }))).toEqual([]);
    expect(labels([...two, reply(1, 9, "2026-10-21", [BLG], { stances: [[0.95, 0]] })])).toEqual([]);
  });

  it("labels 实锤 from three replies at p ≥ 0.7 however few threads the per-thread cap allows", () => {
    expect(labels(spread(1, 3, 2, "2026-10-20", [BLG], { stances: [[0, 0.95]] })).map((l) => [l.dir, l.tier, l.n])).toEqual([[-1, 2, 3]]);
  });

  it("labels 实锤 from one reply at p ≥ 0.7 whose author feels strongly, either way, but not a mild one or one with an unseen picture", () => {
    const hate = [reply(1, 1, "2026-10-20", [BLG], { stances: [[0, 0.95]], strong: [0.95] })];
    expect(labels(hate).map((l) => [l.name, l.dir, l.tier, l.n])).toEqual([["BLG", -1, 2, 1]]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { stances: [[0.95, 0]], strong: [0.95] })]).map((l) => [l.dir, l.tier])).toEqual([[1, 2]]);
    expect(labels([{ ...hate[0]!, hasImage: true }])).toEqual([]);
    const seen = { ...hate[0]!, hasImage: true, classification: { ...hate[0]!.classification!, imagesSeen: true } };
    expect(labels([seen]).map((l) => l.tier)).toEqual([2]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { stances: [[0, 0.95]], strong: [0.65] })])).toEqual([]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { stances: [[0, 0.65]], strong: [0.95] })])).toEqual([]);
    // Two mild remarks in two threads make 疑似.
    const mild = reply(1, 2, "2026-10-21", [BLG], { stances: [[0, 0.95]], strong: [0.2] });
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { stances: [[0, 0.95]], strong: [0.2] }), mild]).map((l) => l.tier)).toEqual([1]);
    expect(labels([...hate, reply(1, 2, "2026-10-21", [BLG], { stances: [[0.95, 0]], strong: [0.1] })])).toEqual([]);
  });

  it("keeps a lone strong label tentative when other readings don't confirm its direction", () => {
    const read = (classifier: string, support: number, promptVer = "s4"): StoredClassification => ({
      classifier, promptVer, candidates: [WEI], imagesSeen: false,
      answers: replyAnswers({ stances: [[support, 0]], strong: [0.9] }, [WEI.key]),
    });
    const best = read("claude-sonnet-5-5", 0.95);
    const unsure = read("claude-haiku-5-5", 0.6);
    const agrees = read("gpt-6.2-sol@low", 0.9);
    const one = reply(1, 1, "2026-10-20", [WEI], FAN);
    const withPeers = (...peers: StoredClassification[]) => ({ ...one, classification: effective([best, ...peers], null, ["s4"]) });
    const tentative = withPeers(read("claude-haiku-5-5", 0.6, "s2"));
    expect(labels([tentative])).toMatchObject([{ tier: 1, dir: 1, evidence: [one.pid] }]);
    expect(labels([withPeers(unsure, read("gpt-6.2-sol@low", 0.9, "s2"))])[0]!.tier).toBe(1);
    expect(labels([withPeers(unsure, agrees)])[0]!.tier).toBe(2);
    expect(labels([tentative, reply(1, 2, "2026-10-21", [WEI], FAN)])[0]!.tier).toBe(2);
  });

  it("checks strength, conflicting evidence and unseen images for card-only labels", () => {
    const r = reply(1, 1, "2026-10-20", [BLG, WEI], { stances: [[0.7, 0], [0, 0.95]], strong: [0.6, 0.59] });
    const card = run([r]).get(1)!;
    expect(card.labels).toEqual([]);
    expect(card.cardOnly).toEqual([{ name: "BLG", dir: 1, tier: 1, n: 1, evidence: [r.pid] }]);
    expect(card.related).toEqual([r.pid]);
    expect(run([r], ["1\u0000BLG 粉"]).get(1)!.cardOnly?.[0]?.disputed).toBe(true);
    expect(run([{ ...r, hasImage: true }]).get(1)!.cardOnly).toBeUndefined();
    const unsure = { ...r, classification: { ...r.classification!, unconfirmed: [BLG.key] } };
    expect(run([unsure]).get(1)!.cardOnly).toBeUndefined();
    const opposite = reply(1, 2, "2026-10-21", [BLG], { stances: [[0, 0.9]] });
    expect(run([r, opposite]).get(1)!.cardOnly).toBeUndefined();
  });

  it("keeps the latest card-only period even when the same argument has two replies", () => {
    const earlier = reply(1, 1, "2026-10-21", [BLG], { ...FAN, strong: [0.6] });
    const recent = spread(1, 2, 1, "2026-12-01", [WEI], { stances: [[0, 0.85]], strong: [0.6] }, 2);
    const card = run([earlier, ...recent]).get(1)!;
    expect(card.cardOnly).toMatchObject([{ name: "Wei", dir: -1, tier: 1, n: 2 }]);
  });

  it("under a prompt that did not ask how strongly, labels 疑似 黑 from one reply that attacks and insults at p ≥ 0.7", () => {
    const attack = { stances: [[0, 0.95]], purpose: ATTACK, insult: 0.95 } satisfies AnswerSpec;
    expect(labels([reply(1, 1, "2026-10-20", [BLG], attack)]).map((l) => [l.dir, l.tier])).toEqual([[-1, 1]]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { ...attack, strong: [0.2] })])).toEqual([]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { ...attack, insult: 0.65 })])).toEqual([]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { ...attack, purpose: { argue: 1 } })])).toEqual([]);
    expect(labels([reply(1, 1, "2026-10-20", [BLG], { ...attack, stances: [[0.95, 0]] })])).toEqual([]);
  });

  it("lets a reply at p ≥ 0.7 the other way veto a label even when the per-thread cap leaves it uncounted", () => {
    const rows = [
      reply(1, 1, "2026-10-20", [BLG], { stances: [[0, 0.97]], purpose: ATTACK, insult: 0.95 }),
      reply(1, 1, "2026-10-20", [BLG], { stances: [[0, 0.97]], purpose: ATTACK, insult: 0.95 }),
      reply(1, 1, "2026-10-21", [BLG], { stances: [[0.93, 0]] }),
      reply(1, 1, "2026-10-21", [BLG], { stances: [[0.5, 0]] }),
    ];
    expect(labels(rows)).toEqual([]);
  });

  it("counts one text pasted into several threads once", () => {
    const pasted = spread(1, 2, 2, "2026-10-20", [BLG], { stances: [[0, 0.95]] }).map((r) => ({ ...r, textHash: "same" }));
    expect(labels(pasted)).toEqual([]);
  });

  it("keeps at most 5 evidence pids, each at p ≥ 0.7, strongest first, and counts only those replies", () => {
    const strong = [1, 0.95, 0.9, 0.85, 0.8, 0.75].map((p, i) => reply(1, 1 + (i % 3), "2026-10-20", [BLG], { stances: [[p, 0]] }));
    const label = labels([...strong, ...spread(1, 4, 2, "2026-10-21", [BLG], { stances: [[0.6, 0]] }, 10)])[0]!;
    expect(label.evidence).toEqual(strong.slice(0, 5).map((r) => r.pid));
    expect(label.n).toBe(6);
  });

  it("publishes no label without a floor at p ≥ 0.7 to show as evidence", () => {
    expect(labels(spread(1, 14, 14, "2026-10-20", [BLG], { stances: [[0.69, 0]] }))).toEqual([]);
  });

  it("drops evidence older than 365 days", () => {
    expect(run(spread(1, 9, 3, "2025-11-01", [BLG], FAN)).has(1)).toBe(false);
  });
});

describe("current period", () => {
  it("takes the most recent period with a label", () => {
    expect(periodOf(at("2026-08-01"))).not.toBe(periodOf(at("2026-10-20")));
    const rows = [
      ...spread(1, 9, 3, "2026-08-01", [WEI], FAN, 1),
      ...spread(1, 9, 3, "2026-10-20", [BLG], FAN, 10),
      reply(1, 20, "2026-12-01", [TES], { ...FAN, strong: [0.6] }),
    ];
    const card = run(rows).get(1)!;
    expect(card.labels.map((l) => l.name)).toEqual(["BLG"]);
    expect(card.cardOnly).toBeUndefined();
  });

  it("marks a label disputed by its label text", () => {
    const rows = spread(1, 9, 3, "2026-10-20", [BLG], FAN, 10);
    expect(run(rows, ["1\u0000BLG 粉"]).get(1)!.labels.map((l) => [l.name, l.disputed])).toEqual([["BLG", true]]);
    expect(labels(rows)[0]!.disputed).toBeUndefined();
  });
});

describe("style", () => {
  it("shows a 端水大师's related reply alongside the style", () => {
    const remark = reply(1, 5, "2026-10-21", [WEI], FAN);
    const card = run([...spread(1, 4, 2, "2026-10-20", [BLG], REASONED, 1), ...spread(1, 4, 2, "2026-10-20", [TES], REASONED, 3), remark]).get(1)!;
    expect(card.labels).toEqual([]);
    expect(card.style).toBe("neutral");
    expect(card.related).toEqual([remark.pid]);
  });

  it("needs stances on two different teams and 8 classified replies in 3 threads", () => {
    const SN: Candidate = { key: "t:sn", name: "SN" }, WBG: Candidate = { key: "t:wbg", name: "WBG" };
    const style = (rows: ReplyRow[]) => run(rows).get(1)!.style;
    expect(style([...spread(1, 4, 2, "2026-10-20", [WEI], REASONED, 1), ...spread(1, 4, 2, "2026-10-20", [BLG], REASONED, 3)])).toBeNull();
    expect(style([...spread(1, 4, 2, "2026-10-20", [SN], REASONED, 1), ...spread(1, 4, 2, "2026-10-20", [WBG], REASONED, 3)])).toBeNull();
    expect(style(spread(1, 7, 4, "2026-10-20", [BLG], MOCKING))).toBeNull();
    expect(style(spread(1, 8, 2, "2026-10-20", [BLG], MOCKING))).toBeNull();
  });

  it("calls a sarcastic mocker with no side 乐子人 (troll), unless that is disputed", () => {
    const rows = spread(1, 8, 4, "2026-10-20", [BLG], MOCKING);
    expect(run(rows).get(1)!.style).toBe("troll");
    expect(run(rows, ["1\u0000乐子人"]).get(1)!.style).toBeNull();
  });
});

describe("declared and activity", () => {
  it("links clear remarks from different threads without turning them into labels", () => {
    const first = reply(1, 1, "2026-12-01", [TES], FAN);
    const latest = reply(1, 1, "2026-12-02", [TES], FAN);
    const other = reply(1, 2, "2026-12-01", [WEI], { stances: [[0, 0.9]] });
    const mild = reply(1, 3, "2026-12-03", [BLG], REASONED);
    const unseen = { ...reply(1, 4, "2026-12-03", [BLG], FAN), hasImage: true };
    const older = reply(1, 5, "2026-11-30", [WEI], FAN);
    const oldest = reply(1, 6, "2026-11-29", [TES], { stances: [[0, 0.9]] });
    const card = run([mild, other, latest, unseen, first, oldest, older]).get(1)!;
    expect(card.labels).toEqual([]);
    expect(card.related).toEqual([latest.pid, other.pid, older.pid]);
    expect(run([first, { ...latest, tid: 2 }]).get(1)!.related).toBeUndefined();
  });

  it("links self-declared floors at ≥ 0.85 only, newest first, without saying for whom", () => {
    const rows = [
      reply(1, 1, "2026-10-20", [BLG], { ...FAN, self_declared: 0.9 }),
      reply(1, 2, "2026-10-22", [TES], { stances: [[0, 0.9]], self_declared: 0.95 }),
      reply(1, 3, "2026-10-23", [WEI], { ...FAN, self_declared: 0.84 }),
    ];
    const card = run(rows).get(1)!;
    expect(card.declared).toEqual([rows[1]!.pid, rows[0]!.pid]);
    expect(card.related).toBeUndefined();
    expect(card.labels).toEqual([]);
  });

  it("counts replies including unclassified ones", () => {
    const rows: ReplyRow[] = [1, 2, 3].map((pid) => ({ pid, tid: pid, uid: 5, postdate: at("2026-12-01"), textHash: `t${pid}`, hasImage: false, classification: null }));
    expect(run(rows).get(5)!.activity).toEqual({ replies: 3, classified: 0 });
  });
});
