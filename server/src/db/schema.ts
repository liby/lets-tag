import type { UserCard } from "@lets-tag/shared";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, index, integer, json, jsonb, pgTable, primaryKey, real, text, timestamp } from "drizzle-orm/pg-core";
import type { HotAnswers, Override, ReplyAnswers } from "../answers.ts";
import type { Candidate } from "../glossary.ts";
import type { Word } from "../words.ts";
import type { Slice } from "../slice.ts";

const nga = (name: string) => bigint(name, { mode: "number" });
const at = (name: string) => timestamp(name, { withTimezone: true });

// Raw text (posts.own_text, quoted_text and their picture paths, hot_replies.text, thread_fields.value,
// classifications.why) is nulled by the hourly purge; queries/retention.ts owns the retention period.

/** One row per (pid, content_hash): the same reply as different installs saw it; quorum is cardinality(observers). */
export const posts = pgTable(
  "posts",
  {
    pid: nga("pid").notNull(),
    contentHash: text("content_hash").notNull(),
    tid: nga("tid").notNull(),
    fid: integer("fid").notNull(),
    uid: nga("uid").notNull(),
    postdate: at("postdate").notNull(),
    ownText: text("own_text"),
    /**
     * sha256 of own_text and its known picture paths, kept after the purge, so one text pasted into several threads
     * counts once.
     */
    textHash: text("text_hash").notNull(),
    quotedText: text("quoted_text"),
    /** Floor number in the thread; null on rows stored before it was kept. */
    lou: integer("lou"),
    quotedPid: nga("quoted_pid"),
    /** Author of the quoted floor, when the page links them: their opt-out hides the quote too. */
    quotedUid: nga("quoted_uid"),
    /** NGA attachment paths of the pictures in own_text (`images`) and quoted_text (`quoted_images`), in text order; "" for a picture off NGA's attachment hosts. */
    images: text("images").array(),
    quotedImages: text("quoted_images").array(),
    imageOnly: boolean("image_only").notNull(),
    /** own_text holds a picture; kept after the purge, since a reply's labels outlive its text. */
    hasImage: boolean("has_image").notNull(),
    observers: text("observers").array().notNull(),
    firstSeen: at("first_seen").notNull().defaultNow(),
    lastSeen: at("last_seen").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "posts_pkey", columns: [t.pid, t.contentHash] }),
    index("posts_tid").on(t.tid),
    // own_text is set on every insert and nulled only by the purge, so this covers the rows not yet purged.
    index("posts_unpurged").on(t.firstSeen).where(sql`${t.ownText} is not null`),
  ],
);

export const postWords = pgTable(
  "post_words",
  {
    pid: nga("pid").notNull(),
    contentHash: text("content_hash").notNull(),
    uid: nga("uid").notNull(),
    vocabularyVer: text("vocabulary_ver").notNull(),
    words: json("words").$type<Word[]>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.pid, t.contentHash] }), index("post_words_uid").on(t.uid)],
);

/** Thread title and opening-post excerpt, versioned and quorum-checked like posts. */
export const threadFields = pgTable(
  "thread_fields",
  {
    tid: nga("tid").notNull(),
    field: text("field").$type<"subject" | "op_excerpt">().notNull(),
    contentHash: text("content_hash").notNull(),
    value: text("value"),
    /** The opening post's author, for op_excerpt; purged with the value. */
    uid: nga("uid"),
    observers: text("observers").array().notNull(),
    lastSeen: at("last_seen").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "thread_fields_pkey", columns: [t.tid, t.field, t.contentHash] }), check("thread_fields_field", sql`${t.field} in ('subject', 'op_excerpt')`)],
);

/** One version of one hot reply as readers saw it in that thread's hot reply box; quorum works as for posts. */
export const hotReplies = pgTable(
  "hot_replies",
  {
    tid: nga("tid").notNull(),
    pid: nga("pid").notNull(),
    /** Of uid, image_only and text together. */
    contentHash: text("content_hash").notNull(),
    uid: nga("uid").notNull(),
    text: text("text"),
    imageOnly: boolean("image_only").notNull(),
    observers: text("observers").array().notNull(),
    firstSeen: at("first_seen").notNull().defaultNow(),
    lastSeen: at("last_seen").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "hot_replies_pkey", columns: [t.tid, t.pid, t.contentHash] })],
);

// Superseded classifications stay: they are what a new prompt version or classifier is compared against.
export const classifications = pgTable(
  "classifications",
  {
    pid: nga("pid").notNull(),
    contentHash: text("content_hash").notNull(),
    /** classifiers.ts CLASSIFIERS id: the model and whatever else changes its answers. */
    classifier: text("classifier").notNull(),
    promptVer: text("prompt_ver").notNull(),
    /** Of the candidates and glossary entries asked with; a glossary change that leaves them alone asks nothing. */
    termsHash: text("terms_hash").notNull(),
    /** The latest glossary version under which termsHash was found current. */
    glossaryVer: text("glossary_ver").notNull(),
    /** The model as its API reported it. */
    model: text("model").notNull(),
    /** The entities asked about, in c0..cN order, as named when asked. */
    candidates: jsonb("candidates").$type<Candidate[]>().notNull(),
    answers: jsonb("answers").$type<ReplyAnswers>().notNull(),
    imagesSeen: boolean("images_seen").notNull(),
    /** The classifier's one-line reason; it can quote the reply, so it is purged with the text. */
    why: text("why"),
    /** Highest support or oppose over the candidates, so a reclassification can pick replies that took a side. */
    stance: real("stance").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ name: "classifications_pkey", columns: [t.pid, t.contentHash, t.classifier, t.promptVer, t.termsHash] }),
    index("classifications_classifier").on(t.classifier, t.promptVer),
  ],
);

export const titleClassifications = pgTable(
  "title_classifications",
  {
    tid: nga("tid").notNull(),
    /** Of the subject. */
    contentHash: text("content_hash").notNull(),
    classifier: text("classifier").notNull(),
    promptVer: text("prompt_ver").notNull(),
    model: text("model").notNull(),
    pClaim: real("p_claim").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "title_classifications_pkey", columns: [t.tid, t.contentHash, t.classifier, t.promptVer] })],
);

/** A hot reply is classified against the title it sits under, so a new title gets a new classification. */
export const hotClassifications = pgTable(
  "hot_classifications",
  {
    tid: nga("tid").notNull(),
    pid: nga("pid").notNull(),
    contentHash: text("content_hash").notNull(),
    subjectHash: text("subject_hash").notNull(),
    classifier: text("classifier").notNull(),
    promptVer: text("prompt_ver").notNull(),
    glossaryVer: text("glossary_ver").notNull(),
    model: text("model").notNull(),
    candidates: jsonb("candidates").$type<Candidate[]>().notNull(),
    answers: jsonb("answers").$type<HotAnswers>().notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "hot_classifications_pkey", columns: [t.tid, t.pid, t.contentHash, t.subjectHash, t.classifier, t.promptVer, t.glossaryVer] })],
);

/** Replies not sent to any classifier: no candidate entity under this glossary version. */
export const skippedReplies = pgTable(
  "skipped_replies",
  {
    pid: nga("pid").notNull(),
    contentHash: text("content_hash").notNull(),
    glossaryVer: text("glossary_ver").notNull(),
  },
  (t) => [primaryKey({ name: "skipped_replies_pkey", columns: [t.pid, t.contentHash, t.glossaryVer] })],
);

export const feedback = pgTable(
  "feedback",
  {
    uid: nga("uid").notNull(),
    /** The label's display text (labelText or STYLE_TEXT), so rewording a label orphans its disputes. */
    label: text("label").notNull(),
    install: text("install").notNull(),
    reason: text("reason").notNull(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "feedback_pkey", columns: [t.uid, t.label, t.install] })],
);

export const optouts = pgTable("optouts", {
  uid: nga("uid").primaryKey(),
  expiresAt: at("expires_at").notNull(),
});

/** PoW challenges are stateless; this only stops one solved challenge minting many tokens. */
export const usedChallenges = pgTable("used_challenges", {
  challenge: text("challenge").primaryKey(),
  expiresAt: at("expires_at").notNull(),
});

/**
 * One row per request an online classifier sent, for its spending caps: written at the most the request can cost before
 * it is sent, then set to what it cost, so a request whose outcome is never known stays counted at its most.
 */
export const modelRequests = pgTable(
  "model_requests",
  {
    id: integer("id").primaryKey().generatedAlwaysAsIdentity(),
    classifier: text("classifier").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    usd: real("usd").notNull(),
    createdAt: at("created_at").notNull().defaultNow(),
  },
  (t) => [index("model_requests_created_at").on(t.createdAt)],
);

/**
 * A person's reading of one reply version, read before any classification and never written by a classifier. `item`
 * freezes what classifiers were shown, so a labeled reply stays usable for evaluation after its text is purged;
 * `item_uids` lists every author in it, so an opt-out can remove the items that show them.
 */
export const overrides = pgTable(
  "overrides",
  {
    pid: nga("pid").notNull(),
    contentHash: text("content_hash").notNull(),
    uid: nga("uid").notNull(),
    stances: jsonb("stances").$type<Override["stances"]>().notNull(),
    purpose: text("purpose"),
    sarcasm: boolean("sarcasm"),
    /** `random`: drawn by the server for evaluation; `case`: a correction, scored apart as a regression case. */
    source: text("source").$type<"random" | "case">().notNull(),
    by: text("by").notNull(),
    note: text("note"),
    item: jsonb("item").$type<Slice>(),
    itemUids: nga("item_uids").array(),
    updatedAt: at("updated_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "overrides_pkey", columns: [t.pid, t.contentHash] }), check("overrides_source", sql`${t.source} in ('random', 'case')`)],
);

export const tableVersions = pgTable("table_versions", {
  version: text("version").primaryKey(),
  generatedAt: at("generated_at").notNull(),
  collect: boolean("collect").notNull(),
});

// json, not jsonb: keeps key order, so cards compare as text.
export const userCards = pgTable("user_cards", {
  uid: nga("uid").primaryKey(),
  card: json("card").$type<UserCard>().notNull(),
});

export const userNames = pgTable(
  "user_names",
  {
    uid: nga("uid").notNull(),
    name: text("name").notNull(),
    observers: text("observers").array().notNull(),
    /** Parallel to observers, most recent first. */
    observedAt: at("observed_at").array().notNull().default(sql`array[now()]`),
    verifiedAt: at("verified_at"),
    firstSeen: at("first_seen").notNull().defaultNow(),
    lastSeen: at("last_seen").notNull().defaultNow(),
  },
  (t) => [primaryKey({ name: "user_names_pkey", columns: [t.uid, t.name] })],
);
