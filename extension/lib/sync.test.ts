import { describe, expect, it } from "vitest";
import type { LabelDelta, LabelTable, UserCard } from "@lets-tag/shared";
import { applyDelta } from "./sync.ts";

const card = (replies: number): UserCard => ({ labels: [], style: null, declared: [], activity: { replies } });

describe("applyDelta", () => {
  it("replaces changed cards, removes users the delta nulls, keeps the rest, and takes the delta's version", () => {
    const table: LabelTable = { version: "v1", rule_ver: "S16", generated_at: 1, collect: true, users: { 1: card(1), 2: card(2), 3: card(3) } };
    const delta: LabelDelta = { version: "v2", base: "v1", rule_ver: "S16.1", generated_at: 2, collect: false, users: { 2: card(20), 3: null, 4: card(4) } };
    expect(applyDelta(table, delta)).toEqual({ version: "v2", rule_ver: "S16.1", generated_at: 2, collect: false, users: { 1: card(1), 2: card(20), 4: card(4) } });
  });
});
