import { describe, expect, it } from "vitest";
import { AnswerError, distribution, effective, PURPOSES, STANCE_OPTIONS, top, type StoredClassification } from "../src/answers.ts";
import type { Candidate } from "../src/glossary.ts";
import { replyAnswers, stance, type AnswerSpec } from "./fixtures.ts";

const NOW = ["s3"] as const;

const SOL = "gpt-6.2-sol@medium";
const SOL_LOW = "gpt-6.2-sol@low";
const HAIKU = "claude-haiku-5-5";
const WEI: Candidate = { key: "p:wei", name: "Wei" };
const BLG: Candidate = { key: "t:blg", name: "BLG" };
const classified = (classifier: string, candidates: Candidate[], spec: AnswerSpec, promptVer: string = NOW[0]): StoredClassification => ({
  classifier,
  promptVer,
  candidates,
  answers: replyAnswers(spec, candidates.map((c) => c.key)),
  imagesSeen: false,
});

describe("effective", () => {
  it("reads the best listed classifier's classification and ignores classifiers not listed", () => {
    const haiku = classified(HAIKU, [WEI], { stances: [[0.9, 0]] });
    const sol = classified(SOL, [BLG], { stances: [[0.8, 0]] });
    expect(effective([haiku, sol], null, NOW)!.candidates).toEqual([BLG]);
    expect(effective([classified("jev-1.14.0", [BLG], { stances: [[1, 0]] }), haiku], null, NOW)!.candidates).toEqual([WEI]);
    expect(effective([classified("jev-1.14.0", [BLG], { stances: [[1, 0]] })], null, NOW)).toBeNull();
  });

  it("reads a classification under the current prompt before a better-ranked one under an older prompt", () => {
    const older = classified(SOL, [BLG], { stances: [[0.8, 0]] }, "s2");
    const current = classified(HAIKU, [WEI], { stances: [[0.9, 0]], strong: [0.95] });
    const e = effective([older, current], null, NOW)!;
    expect(e.candidates).toEqual([WEI]);
    expect(e.unconfirmed).toEqual([]);
    expect(e.strong).toEqual({ [WEI.key]: 0.95 });
    expect(effective([older, current], null, ["s4"])!.candidates).toEqual([BLG]);
    expect(effective([older], null, NOW)!.strong).toBeNull();
  });

  it("keeps the previous answer and its peers until each has a newer reading", () => {
    const older = classified(SOL, [WEI], { stances: [[0.95, 0]] }, "s2");
    const previous = classified(SOL_LOW, [WEI], { stances: [[0.9, 0]], strong: [0.95] });
    const unsure = classified(HAIKU, [WEI], { stances: [[0.3, 0]] });
    const readings = [older, previous, unsure];
    expect(effective(readings, null, ["s4", ...NOW])).toMatchObject({ strong: { [WEI.key]: 0.95 }, unconfirmed: [WEI.key] });
    const updated = { ...previous, promptVer: "s4" };
    expect(effective([older, updated, unsure], null, ["s4", ...NOW])!.unconfirmed).toEqual([WEI.key]);
  });

  it("keeps how strongly the author feels only for entities whose stance it still reads", () => {
    const sol = classified(SOL, [WEI, BLG], { stances: [[0.95, 0], [0, 0.95]], strong: [0.95, 0.95] });
    const against = classified(HAIKU, [WEI], { stances: [[0, 0.9]] });
    expect(effective([sol, against], null, NOW)!.strong).toEqual({ [BLG.key]: 0.95 });
    expect(effective([sol], { stances: [{ ...BLG, stance: "oppose" }], purpose: null, sarcasm: null }, NOW)!.strong).toEqual({ [WEI.key]: 0.95 });
  });

  it("counts nothing for an entity two listed classifiers call in opposite directions at YES or above", () => {
    const sol = classified(SOL, [WEI, BLG], { stances: [[0.9, 0], [0.8, 0]] });
    const against = classified(HAIKU, [BLG, WEI], { stances: [[0.8, 0], [0, 0.75]] });
    const e = effective([sol, against], null, NOW)!;
    expect(e.stances[WEI.key]).toBeUndefined();
    expect(e.stances[BLG.key]).toBeDefined();
    expect(e.conflicts).toEqual(["p:wei"]);
    const unsure = classified(HAIKU, [WEI], { stances: [[0, 0.6]] });
    expect(effective([sol, unsure], null, NOW)!.stances[WEI.key]).toBeDefined();
    expect(effective([sol, classified("jev-1.14.0", [WEI], { stances: [[0, 1]] })], null, NOW)!.conflicts).toEqual([]);
  });

  it("finds the conflict between two lower-ranked classifiers even when the best one is unsure or not asked", () => {
    const sides = [classified(SOL_LOW, [WEI], { stances: [[0.95, 0]] }), classified(HAIKU, [WEI], { stances: [[0, 0.95]] })];
    const e = effective([classified(SOL, [WEI], { stances: [[0.6, 0]] }), ...sides], null, NOW)!;
    expect(e.stances[WEI.key]).toBeUndefined();
    expect(e.conflicts).toEqual(["p:wei"]);
    expect(effective([classified(SOL, [BLG], { stances: [[0.6, 0]] }), ...sides], null, NOW)!.conflicts).toEqual(["p:wei"]);
  });

  it("puts a person's reading of the stances, purpose and sarcasm over any classification", () => {
    const sol = classified(SOL, [WEI, BLG], { stances: [[0.9, 0], [0.8, 0]], purpose: { troll: 1 } });
    const e = effective([sol], { stances: [{ ...BLG, stance: "oppose" }], purpose: null, sarcasm: true }, NOW)!;
    expect(e.candidates).toEqual([WEI, BLG]);
    expect(e.stances[WEI.key]).toEqual(sol.answers.stances[WEI.key]);
    expect(e.stances[BLG.key]).toEqual({ support: 0, oppose: 1, neutral: 0, not_about: 0 });
    expect(e.purpose).toEqual(sol.answers.purpose);
    expect(e.sarcasm).toBe(1);
    // A person's reading of the stances or purpose says nothing about whether anyone looked at the pictures.
    const looked = { ...sol, imagesSeen: true };
    expect(effective([looked], { stances: [{ ...BLG, stance: "oppose" }], purpose: null, sarcasm: null }, NOW)!.imagesSeen).toBe(false);
    expect(effective([looked], { stances: [], purpose: "attack", sarcasm: null }, NOW)!.imagesSeen).toBe(false);
    expect(effective([looked], { stances: [], purpose: null, sarcasm: true }, NOW)!.imagesSeen).toBe(true);
    const against = classified(HAIKU, [BLG], { stances: [[0, 0.9]] });
    expect(effective([sol, against], { stances: [{ ...BLG, stance: "support" }], purpose: null, sarcasm: null }, NOW)!.conflicts).toEqual([]);
    const only = effective([], { stances: [{ ...WEI, stance: "support" }], purpose: "cheer", sarcasm: null }, NOW)!;
    expect(only.purpose).toMatchObject({ cheer: 1, argue: 0 });
    expect([only.sarcasm, only.insult]).toEqual([null, null]);
  });
});

describe("distribution", () => {
  it("takes every option and no other, each within 0..1, adding up to about 1", () => {
    expect(distribution(stance(0.66, 0.33), STANCE_OPTIONS, "stance")).toEqual(stance(0.66, 0.33));
    for (const bad of [{ support: 0.9, oppose: 0.1 }, { ...stance(0.8, 0.1), other: 0 }, { ...stance(0.8, 0.1), neutral: -0.1 }, { support: 0.9, oppose: 0.9, neutral: 0, not_about: 0 }, null, "support"])
      expect(() => distribution(bad, STANCE_OPTIONS, "stance")).toThrow(AnswerError);
    expect(() => distribution({ argue: 1 }, PURPOSES, "purpose")).toThrow(AnswerError);
  });
});

describe("top", () => {
  it("returns the most probable option, and the same one on a tie whatever order jsonb gives the keys", () => {
    expect(top({ agree: 0.2, disagree: 0.75, neither: 0.05 })).toEqual({ option: "disagree", p: 0.75 });
    expect(top({ attack: 0.5, troll: 0.5 })).toEqual({ option: "attack", p: 0.5 });
    expect(top({ troll: 0.5, attack: 0.5 })).toEqual({ option: "attack", p: 0.5 });
  });
});
