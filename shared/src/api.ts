import { z } from "zod/mini";

/** NGA boards the extension works on, fid → name, in the order the settings page lists them. */
export const BOARDS: ReadonlyMap<number, string> = new Map([
  [-152678, "英雄联盟 Let's Gank"],
  [479, "联盟赛事"],
  [510557, "场外杂谈"],
]);

export const HOT_MAX = 10;
export const LOOKUP_MAX = 30;
export const NAME_MAX = 40;
export const OBSERVE_MAX_THREADS = 20;
/** How long a self-removal hides a card and its nicknames. */
export const OPTOUT_DAYS = 30;
/** Feedback from this many distinct installs on one uid + label marks it disputed. */
export const DISPUTE_INSTALLS = 3;

const positive = z.int().check(z.positive());
const nonnegative = z.int().check(z.nonnegative());
export const uid = positive;
const pid = nonnegative; // the opening post of a thread has pid 0
const nickname = z.string().check(z.maxLength(NAME_MAX));

/** 1 = 粉, -1 = 黑. */
const Dir = z.union([z.literal(1), z.literal(-1)]);
type Dir = z.infer<typeof Dir>;

/**
 * Tag wording: an official name plus 粉 or 黑. Feedback is keyed by the shown text (this or STYLE_TEXT), so rewording
 * either orphans the disputes already filed.
 */
export const labelText = (name: string, dir: Dir): string => name + (dir > 0 ? "粉" : "黑");

export const STYLE_TEXT = { neutral: "端水大师", troll: "乐子人" } as const;

export const PICTURE_URL_MAX = 500;
export const PICTURES_MAX = 100;
/** Each picture's address in a text, one per IMAGE_TEXT in order, "" where the page gave none; absent, the pictures count as unknown. */
const pictures = z.optional(z.array(z.string().check(z.maxLength(PICTURE_URL_MAX))).check(z.maxLength(PICTURES_MAX)));

export const Quoted = z.object({
  pid: z.nullable(pid),
  uid: z.nullable(uid),
  text: z.string().check(z.maxLength(1000)),
  images: pictures,
});
export type Quoted = z.infer<typeof Quoted>;

/** How uploaded text shows a picture; its address travels separately (`images`). */
export const IMAGE_TEXT = "[图片]";

/** One reply as the reader's browser saw it. Anonymous floors are never sent. */
export const ReplyObservation = z.object({
  pid,
  uid,
  name: z.optional(nickname),
  lou: nonnegative,
  postdate: positive, // unix seconds
  own_text: z.string().check(z.maxLength(5000)),
  quoted: z.nullable(Quoted),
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
  text: z.string().check(z.maxLength(5000)),
  image_only: z.boolean(),
});
export type HotObservation = z.infer<typeof HotObservation>;

export const ThreadObservation = z.object({
  tid: positive,
  fid: z.int(),
  subject: z.string().check(z.maxLength(200)),
  op_excerpt: z.string().check(z.maxLength(300)),
  /** The opening post's author, when this page shows the opening post. */
  op_uid: z.nullable(uid),
  op_name: z.optional(nickname),
  page: positive,
  pages_total: positive,
  replies: z.array(ReplyObservation).check(z.maxLength(30)),
  hot: z._default(z.array(HotObservation).check(z.maxLength(HOT_MAX)), []),
});
export type ThreadObservation = z.infer<typeof ThreadObservation>;

export const ObserveRequest = z.object({
  batch: /* @__PURE__ */ z.array(ThreadObservation).check(z.minLength(1), z.maxLength(OBSERVE_MAX_THREADS)),
});
export type ObserveRequest = z.infer<typeof ObserveRequest>;

export const InstallChallenge = z.object({ challenge: z.string(), difficulty: z.int() });
export type InstallChallenge = z.infer<typeof InstallChallenge>;
export const InstallRequest = z.object({ challenge: z.string(), nonce: z.string().check(z.maxLength(32)) });
export const InstallResponse = z.object({ token: z.string() });

export const ReadTokenRequest = z.union([z.strictObject(InstallRequest.shape), z.strictObject({ turnstile: z.string() })]);
export type ReadTokenRequest = z.infer<typeof ReadTokenRequest>;
export const ReadTokenError = z.enum([
  "bad_request", "turnstile_unavailable", "turnstile_failed",
  "challenge_malformed", "challenge_signature", "challenge_expired", "challenge_work", "challenge_used",
]);
export const ReadTokenResponse = z.object({ token: z.string(), expires_at: z.int() });
export type ReadTokenResponse = z.infer<typeof ReadTokenResponse>;

/** Tier 2 = 实锤, 1 = 疑似. */
export const Label = z.object({
  name: z.string(),
  dir: Dir,
  tier: z.union([z.literal(1), z.literal(2)]),
  /** Replies the model is confident about in this direction; it orders labels of the same tier, which rests on soft sums instead. */
  n: z.int(),
  evidence: z.array(z.int()).check(z.maxLength(5)), // pids
  disputed: z.optional(z.boolean()),
});
export type Label = z.infer<typeof Label>;

export const MAX_CARD_POSTS = 3;
export const UserCard = z.object({
  labels: z.array(Label),
  /** Older clients can display anything in labels on the floor. */
  cardOnly: z.optional(z.array(Label)),
  style: z.nullable(z.enum(["neutral", "troll"])),
  /**
   * Floors where the person declared a side, newest first. The card links them and never makes them a tag, because
   * most self-declarations are irony, self-mockery or a disclaimer.
   */
  declared: z.array(pid).check(z.maxLength(MAX_CARD_POSTS)),
  /** Original links stay available when the reader hides tentative labels. */
  related: z.optional(z.array(pid).check(z.maxLength(MAX_CARD_POSTS))),
  activity: z.object({ replies: z.int(), classified: z.optional(z.int()) }),
});
export type UserCard = z.infer<typeof UserCard>;

const TableMeta = z.object({
  version: z.string(),
  rule_ver: z.string(),
  generated_at: z.int(),
});

export const UsersLookupRequest = z.object({
  uids: z.array(uid).check(z.minLength(1), z.maxLength(LOOKUP_MAX), z.refine((uids) => new Set(uids).size === uids.length)),
});
export type UsersLookupRequest = z.infer<typeof UsersLookupRequest>;

export function authorName(value: unknown) {
  const name = typeof value === "string" ? value.trim() : "";
  return name && name.length <= NAME_MAX && !/^UID\d+$/.test(name) ? name : undefined;
}

export const nameKey = (name: string) => name.replace(/[A-Z]/g, (c) => c.toLowerCase());
export const UsersByNameRequest = z.object({ name: z.string().check(z.trim(), z.minLength(1), z.maxLength(NAME_MAX)) });
export type UsersByNameRequest = z.infer<typeof UsersByNameRequest>;

export const UsersResponse = z.object({
  table: TableMeta,
  collect: z.boolean(),
  users: z.record(
    z.string().check(z.regex(/^[1-9]\d*$/)),
    z.object({
      card: z.nullable(UserCard),
      names: z.nullable(z.object({ current: nickname, former: z.array(nickname), seen_at: z.int() })),
    }).check(z.refine((user) => user.card !== null || user.names !== null)),
  ),
});
export type UsersResponse = z.infer<typeof UsersResponse>;

/** One of NGA's hot replies, as the server classified it. */
export const HotReply = z.object({
  pid,
  /** false: not enough readers have uploaded this thread's first page with this reply in its hot reply box yet. */
  seen: z.boolean(),
  /** null when the model was not confident or the title makes no claim. */
  toward_op: z.nullable(z.enum(["agree", "disagree"])),
  side: z.nullable(z.object({ name: z.string(), dir: Dir })),
  image_only: z.boolean(),
  classified: z.boolean(),
});
export type HotReply = z.infer<typeof HotReply>;

export const ThreadHotRequest = z.object({
  tid: positive,
  pids: z.array(positive).check(z.maxLength(HOT_MAX)),
});
export type ThreadHotRequest = z.infer<typeof ThreadHotRequest>;

export const ThreadHot = z.object({
  tid: z.int(),
  title_has_claim: z.nullable(z.boolean()),
  hot: z.array(HotReply).check(z.maxLength(HOT_MAX)),
});
export type ThreadHot = z.infer<typeof ThreadHot>;

/** Self-removal is its own request (OptoutRequest), with its own quota. */
export const FeedbackRequest = z.object({ uid, label: z.string().check(z.maxLength(40)), reason: z.enum(["stance_wrong", "outdated", "term_wrong"]) });
export type FeedbackRequest = z.infer<typeof FeedbackRequest>;

export const OptoutRequest = z.object({ uid });

export const UserWordsRequest = z.strictObject({ uid });
export type UserWordsRequest = z.infer<typeof UserWordsRequest>;
export const EXCERPT_MAX = 160;
export const WORD_POSTS_MAX = 20;
export const UserWords = z.object({
  replies: nonnegative,
  words: z.array(z.object({
    text: z.string(),
    kind: z.enum(["name", "game", "meme", "lead", "tail"]),
    n: positive,
    posts: z.array(nonnegative).check(z.maxLength(WORD_POSTS_MAX)),
  })),
  posts: z.array(z.object({
    pid,
    tid: positive,
    posted_at: z.int(),
    excerpts: z.array(z.object({ text: z.string().check(z.maxLength(EXCERPT_MAX)), marks: z.array(z.tuple([nonnegative, nonnegative, nonnegative])) })),
  })),
});
export type UserWords = z.infer<typeof UserWords>;
