import { createHash } from "node:crypto";
import { z } from "zod";
import { sideOf } from "../src/answers.ts";
import { parseReplies, render, slicePictures } from "../src/prompt.ts";
import { authorsKnown, sliceAuthors, type Slice, type Target } from "../src/slice.ts";

export const MAX_SAMPLE = 48;
export const selection = z.array(z.int().positive()).min(1).max(MAX_SAMPLE).refine(ids => new Set(ids).size === ids.length, "Duplicate reply");
export const plan = z.array(z.strictObject({ pid: z.int().positive(), digest: z.string().length(64) })).min(1);
export const comparison = z.strictObject({ a: z.literal("s4"), b: z.literal("s5"), classifier: z.string().min(1) });

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function eligible(slice: Slice) {
  return slice.kind === "reply" && authorsKnown(slice) && !slicePictures(slice).length &&
    !/https?:|www\.|\[uid|\d{7,}|Reply to |@|\[图片\]|\[pid|\[url|\[img|用户ID/i.test(render(slice, null).user);
}

const reading = z.strictObject({ direction: z.union([z.literal(-1), z.literal(0), z.literal(1)]), strength: z.number().min(0).max(1) });
export const progress = z.strictObject({
  plan: z.string(), checksum: z.string(),
  answers: z.array(z.strictObject({ a: z.array(reading).optional(), b: z.array(reading).optional() })),
});
export type Progress = z.infer<typeof progress>;
export const context = z.array(z.string().length(64)).optional();
export function contextOf(slice: Slice, uid: number) {
  return sliceAuthors(slice).filter(id => id !== uid).map(digest);
}
export const pair = z.strictObject({
  pid: z.int(), contentHash: z.string(), key: z.string(), a: reading, b: reading, context: context.unwrap(), digest: z.string().length(64),
});

// The production parser ignores extras. A sample needs exactly one answer per floor and candidate.
const single = z.object({ targets: z.tuple([z.object({ stances: z.array(z.unknown()) })]) });

export function sampleAnswer(slice: Slice, target: Pick<Target, "pid" | "contentHash">, output: unknown, attached: string[] | null) {
  const { classified, rejected } = parseReplies(slice, output, attached);
  const result = classified.find(r => r.pid === target.pid && r.contentHash === target.contentHash);
  if (!result) throw new Error("Missing paired answer: " + rejected[0]?.reason);
  const shape = single.safeParse(output);
  if (!shape.success || shape.data.targets[0].stances.length !== Object.keys(result.answers.stances).length) throw new Error("Ambiguous paired answer");
  return result;
}

export function readings(slice: Slice, target: Target, output: unknown) {
  const result = sampleAnswer(slice, target, output, null);
  return target.candidates.map(({ key }) => reading.parse({
    direction: sideOf(result.answers.stances[key]), strength: result.answers.strong?.[key],
  }));
}
