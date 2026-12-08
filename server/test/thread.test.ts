import { describe, expect, it } from "vitest";
import type { HotRow } from "../src/db/queries/threads.ts";
import { hotReply } from "../src/thread.ts";
import { hotAnswers, type AnswerSpec } from "./fixtures.ts";

const row = (spec: AnswerSpec | null, extra: Partial<HotRow> = {}): HotRow => ({
  pid: 1,
  imageOnly: false,
  nothingToClassify: false,
  textGone: false,
  classification: spec ? { candidates: [{ key: "p:wei", name: "Wei" }, { key: "t:blg", name: "BLG" }], answers: hotAnswers(spec, ["p:wei", "t:blg"]) } : null,
  ...extra,
});

describe("hot reply gating", () => {
  it("shows toward_op and side at probability ≥ 0.7, and 没看懂 (null) below it or for neither", () => {
    const r = hotReply(row({ stances: [[0.75, 0.1], [0.2, 0.6]], toward_op: { agree: 0.2, disagree: 0.7, neither: 0.1 } }), true);
    expect(r).toEqual({ pid: 1, seen: true, image_only: false, classified: true, toward_op: "disagree", side: { name: "Wei", dir: 1 } });
    const unsure = hotReply(row({ stances: [[0.69, 0.1]], toward_op: { agree: 0.69, disagree: 0.2, neither: 0.11 } }), true);
    expect([unsure.toward_op, unsure.side, unsure.classified]).toEqual([null, null, true]);
    expect(hotReply(row({ stances: [], toward_op: { agree: 0.05, disagree: 0.05, neither: 0.9 } }), true).toward_op).toBeNull();
  });

  it("picks the most confident side, including an opposing one, and breaks a tie for the reply's own mention, listed first", () => {
    expect(hotReply(row({ stances: [[0.7, 0.2], [0.05, 0.9]] }), false).side).toEqual({ name: "BLG", dir: -1 });
    expect(hotReply(row({ stances: [[0.8, 0], [0.8, 0]] }), false).side).toEqual({ name: "Wei", dir: 1 });
  });

  it("never shows toward_op when the title makes no claim", () => {
    const r = hotReply(row({ stances: [], toward_op: { agree: 0.9, disagree: 0.05, neither: 0.05 } }), false);
    expect([r.toward_op, r.classified]).toEqual([null, true]);
  });

  it("stays unclassified until both the reply and the title are classified", () => {
    expect(hotReply(row(null), true).classified).toBe(false);
    expect(hotReply(row({ stances: [] }), null).classified).toBe(false);
  });

  it("settles what is still missing once the text is purged, keeping the answers it has", () => {
    expect(hotReply(row({ stances: [[0.9, 0]] }, { textGone: true }), true)).toMatchObject({ classified: true, toward_op: null, side: { name: "Wei", dir: 1 } });
  });
});
