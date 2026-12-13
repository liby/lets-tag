import { z } from "zod";

/** NGA boards the extension works on, fid → name, in the order the settings page lists them. */
export const BOARDS: ReadonlyMap<number, string> = new Map([
  [-152678, "英雄联盟 Let's Gank"],
  [479, "联盟赛事"],
  [510557, "场外杂谈"],
]);

/** Most hot replies (热点回复) one upload carries per thread, and one /v1/thread request asks about. */
export const HOT_MAX = 10;
export const OBSERVE_MAX_THREADS = 20;
/** How long a self-removal keeps an account out of the table. */
export const OPTOUT_DAYS = 90;
/** Feedback from this many distinct installs on one uid + label marks it disputed. */
export const DISPUTE_INSTALLS = 3;

const uid = z.number().int().positive();
const pid = z.number().int().nonnegative(); // the opening post of a thread has pid 0

/** 1 = 粉, -1 = 黑. */
const Dir = z.union([z.literal(1), z.literal(-1)]);
type Dir = z.infer<typeof Dir>;

/**
 * Tag wording: an official name plus 粉 or 黑. Feedback is keyed by the shown text (this or STYLE_TEXT), so rewording
 * either orphans the disputes already filed.
 */
export const labelText = (name: string, dir: Dir): string => `${name} ${dir > 0 ? "粉" : "黑"}`;

export const STYLE_TEXT = { neutral: "端水大师", troll: "乐子人" } as const;

export const PICTURE_URL_MAX = 500;
export const PICTURES_MAX = 100;
/** Each picture's address in a text, one per IMAGE_TEXT in order, "" where the page gave none; absent, the pictures count as unknown. */
const pictures = z.array(z.string().max(PICTURE_URL_MAX)).max(PICTURES_MAX).optional();

export const Quoted = z.object({
  pid: pid.nullable(),
  uid: uid.nullable(),
  text: z.string().max(1000),
  images: pictures,
});
export type Quoted = z.infer<typeof Quoted>;

/** How uploaded text shows a picture; its address travels separately (`images`). */
export const IMAGE_TEXT = "[图片]";

/** One reply as the reader's browser saw it. Anonymous floors are never sent. */
export const ReplyObservation = z.object({
  pid,
  uid,
  lou: z.number().int().nonnegative(),
  postdate: z.number().int().positive(), // unix seconds
  own_text: z.string().max(5000),
  quoted: Quoted.nullable(),
  image_only: z.boolean(),
  images: pictures,
});
export type ReplyObservation = z.infer<typeof ReplyObservation>;

/**
 * One of NGA's hot replies (热点回复) as its hot reply box on the thread's first page shows it: the reply's own words,
 * without its quote, and nothing else.
 */
export const HotObservation = z.object({
  pid,
  uid,
  text: z.string().max(5000),
  image_only: z.boolean(),
});
export type HotObservation = z.infer<typeof HotObservation>;

export const ThreadObservation = z.object({
  tid: z.number().int().positive(),
  fid: z.number().int(),
  subject: z.string().max(200),
  op_excerpt: z.string().max(300),
  /** The opening post's author, when this page shows the opening post. */
  op_uid: uid.nullable(),
  page: z.number().int().positive(),
  pages_total: z.number().int().positive(),
  replies: z.array(ReplyObservation).max(30),
  hot: z.array(HotObservation).max(HOT_MAX).default([]),
});
export type ThreadObservation = z.infer<typeof ThreadObservation>;

export const ObserveRequest = z.object({ batch: z.array(ThreadObservation).min(1).max(OBSERVE_MAX_THREADS) });
export type ObserveRequest = z.infer<typeof ObserveRequest>;

export const InstallChallenge = z.object({ challenge: z.string(), difficulty: z.number().int() });
export type InstallChallenge = z.infer<typeof InstallChallenge>;
export const InstallRequest = z.object({ challenge: z.string(), nonce: z.string().max(32) });
export const InstallResponse = z.object({ token: z.string() });

/** Counts leading zero bits; the install proof-of-work asks for `difficulty` of them in sha256(challenge + nonce). */
export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (const b of bytes) {
    if (b === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(b) - 24;
  }
  return bits;
}

export async function solvePow(challenge: string, difficulty: number): Promise<string> {
  const enc = new TextEncoder();
  for (let n = 0; ; n++) {
    const nonce = n.toString(36);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(challenge + nonce)));
    if (leadingZeroBits(hash) >= difficulty) return nonce;
  }
}

/** A stance label. `tier` 2 = high (实锤), 1 = mid (疑似, written 「X 黑?」). */
export const Label = z.object({
  name: z.string(),
  dir: Dir,
  tier: z.union([z.literal(1), z.literal(2)]),
  /** Replies the model is confident about in this direction; it orders labels of the same tier, which rests on soft sums instead. */
  n: z.number().int(),
  evidence: z.array(z.number().int()).max(5), // pids
  disputed: z.boolean().optional(),
});
export type Label = z.infer<typeof Label>;

export const MAX_CARD_POSTS = 3;
export const UserCard = z.object({
  labels: z.array(Label),
  /** Older clients can display anything in labels on the floor. */
  cardOnly: z.array(Label).optional(),
  style: z.enum(["neutral", "troll"]).nullable(),
  /**
   * Floors where the person declared a side, newest first. The card links them and never makes them a tag, because
   * most self-declarations are irony, self-mockery or a disclaimer.
   */
  declared: z.array(pid).max(MAX_CARD_POSTS),
  /** Original links stay available when the reader hides tentative labels. */
  related: z.array(pid).max(MAX_CARD_POSTS).optional(),
  activity: z.object({ replies: z.number().int(), classified: z.number().int().optional() }),
});
export type UserCard = z.infer<typeof UserCard>;

export const LabelTable = z.object({
  version: z.string(),
  rule_ver: z.string(),
  generated_at: z.number().int(),
  collect: z.boolean(), // remote switch for uploading
  users: z.record(z.string(), UserCard),
});
export type LabelTable = z.infer<typeof LabelTable>;

export const LabelDelta = LabelTable.extend({
  base: z.string(),
  users: z.record(z.string(), UserCard.nullable()), // null = removed
});
export type LabelDelta = z.infer<typeof LabelDelta>;

/** One of NGA's hot replies, as the server classified it. */
export const HotReply = z.object({
  pid,
  /** false: not enough readers have uploaded this thread's first page with this reply in its hot reply box yet. */
  seen: z.boolean(),
  /** null when the model was not confident or the title makes no claim. */
  toward_op: z.enum(["agree", "disagree"]).nullable(),
  side: z.object({ name: z.string(), dir: Dir }).nullable(),
  image_only: z.boolean(),
  classified: z.boolean(),
});
export type HotReply = z.infer<typeof HotReply>;

export const ThreadHot = z.object({
  tid: z.number().int(),
  title_has_claim: z.boolean().nullable(),
  hot: z.array(HotReply).max(HOT_MAX),
});
export type ThreadHot = z.infer<typeof ThreadHot>;

/** Self-removal is its own request (OptoutRequest), with its own quota. */
export const FeedbackRequest = z.object({ uid, label: z.string().max(40), reason: z.enum(["stance_wrong", "outdated", "term_wrong"]) });
export type FeedbackRequest = z.infer<typeof FeedbackRequest>;

export const OptoutRequest = z.object({ uid });
