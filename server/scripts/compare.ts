import { createHash } from "node:crypto";
import { z } from "zod";
import { sideOf, type ReplyAnswers } from "../src/answers.ts";
import { render, slicePictures } from "../src/prompt.ts";
import { authorsKnown, type Slice } from "../src/slice.ts";

export const selection = z.array(z.int().positive()).min(1);
export const plan = z.array(z.strictObject({ pid: z.int().positive(), digest: z.string().length(64) })).min(1);

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function eligible(slice: Slice) {
  return authorsKnown(slice) && !slicePictures(slice).length &&
    !/https?:|www\.|\[uid|\d{7,}|Reply to |@|\[图片\]|\[pid|\[url|\[img|用户ID/i.test(render(slice, null).user);
}

const reading = z.strictObject({ direction: z.union([z.literal(-1), z.literal(0), z.literal(1)]), strength: z.number().min(0).max(1) });
export const pair = z.strictObject({
  pid: z.int(), contentHash: z.string(), key: z.string(), a: reading, b: reading,
});

export function readingOf(answers: ReplyAnswers, key: string) {
  const stance = answers.stances[key];
  const strength = answers.strong?.[key];
  if (!stance || strength === undefined) throw new Error("Incomplete reading");
  return reading.parse({ direction: sideOf(stance), strength });
}
