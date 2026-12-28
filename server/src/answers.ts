import { classifierRank } from "./classifiers.ts";
import type { Candidate } from "./glossary.ts";

export const STANCE_OPTIONS = ["support", "oppose", "neutral", "not_about"] as const;
export type StanceOption = (typeof STANCE_OPTIONS)[number];
export const PURPOSES = ["argue", "cheer", "attack", "troll", "mediate", "info", "offtopic"] as const;
export type Purpose = (typeof PURPOSES)[number];
export const TOWARD_OP = ["agree", "disagree", "neither"] as const;
export type TowardOp = (typeof TOWARD_OP)[number];

/** A probability per option, adding up to about 1. */
export type Distribution<K extends string> = Record<K, number>;
export type Stance = Distribution<StanceOption>;

/** A model's reading of one reply: `stances` by entity key, one for every candidate it was asked about. */
export interface ReplyAnswers {
  stances: Record<string, Stance>;
  /** By entity key, how strongly the author feels; prompts before s3 did not ask. */
  strong?: Record<string, number>;
  purpose: Distribution<Purpose>;
  sarcasm: number;
  insult: number;
  selfDeclared: number;
}

/** A model's reading of one hot reply, which is also read against the thread's title. */
export interface HotAnswers {
  stances: Record<string, Stance>;
  towardOp: Distribution<TowardOp>;
}

/** Answers that do not answer what was asked; storing them would read a missing answer as 0 and never ask again. */
export class AnswerError extends Error {}

const isProbability = (p: unknown): p is number => typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1;
/** How far a distribution may add up from 1, for rounding; support 0.9 with oppose 0.9 is no answer. */
const SUM_TOLERANCE = 0.1;

export function probability(raw: unknown, what: string): number {
  if (!isProbability(raw)) throw new AnswerError(`no ${what} within 0..1`);
  return raw;
}

/** `raw` once it gives every option of `options` and no other, each within 0..1, adding up to about 1. */
export function distribution<K extends string>(raw: unknown, options: readonly K[], what: string): Distribution<K> {
  const ok =
    typeof raw === "object" &&
    raw !== null &&
    Object.keys(raw).length === options.length &&
    options.every((o) => isProbability((raw as Record<string, unknown>)[o])) &&
    Math.abs(options.reduce((t, o) => t + (raw as Record<K, number>)[o], 0) - 1) <= SUM_TOLERANCE;
  if (!ok) throw new AnswerError(`incomplete or out-of-range ${what}`);
  return Object.fromEntries(options.map((o) => [o, (raw as Record<K, number>)[o]])) as Distribution<K>;
}

/**
 * A probability at or above this counts as yes / as the shown answer, on the models' own numbers. Higher = fewer,
 * safer calls.
 */
export const YES = 0.7;

/** The most probable option. A tie goes to the option name that sorts first, since jsonb does not keep key order. */
export function top<K extends string>(d: Distribution<K>): { option: K; p: number } {
  let best = { option: "" as K, p: -1 };
  for (const [option, p] of (Object.entries(d) as [K, number][]).sort(([x], [y]) => (x < y ? -1 : 1))) if (p > best.p) best = { option, p };
  return best;
}

/** A person's reading of one reply, which no model overwrites (`overrides` table). */
export interface Override {
  stances: (Candidate & { stance: StanceOption })[];
  purpose: string | null;
  sarcasm: boolean | null;
}

export interface StoredClassification {
  classifier: string;
  promptVer: string;
  candidates: Candidate[];
  answers: ReplyAnswers;
  imagesSeen: boolean;
}

/** What aggregation reads of one reply. A field is null when only a person read the reply and left it out. */
export interface Effective {
  /** In the order the best classification was asked, then entities only the override names. */
  candidates: Candidate[];
  /** By entity key; an entity left out counts as no stance. */
  stances: Record<string, Stance>;
  /** By entity key; an entity left out, or the whole map null, was not asked or was read by a person. */
  strong: Record<string, number> | null;
  purpose: Distribution<Purpose> | null;
  sarcasm: number | null;
  insult: number | null;
  selfDeclared: number | null;
  /** The classification these answers come from saw the reply's pictures, so a picture cannot hide what it attacks. */
  imagesSeen: boolean;
  /** Keys of entities two classifiers call in opposite directions and no override settles: counted for nothing. */
  conflicts: string[];
  /** No peer confirms this side under the preferred prompt available to peers for this entity. */
  unconfirmed: string[];
}

const oneHot = <K extends string>(options: readonly K[], chosen: string) => Object.fromEntries(options.map((o) => [o, o === chosen ? 1 : 0])) as Distribution<K>;

export function sideOf(s: Stance | undefined): 1 | -1 | 0 {
  return !s ? 0 : s.support >= YES ? 1 : s.oppose >= YES ? -1 : 0;
}

/**
 * Prefer the first available prompt separately for the leading answer and its peers. Reclassifying one model
 * must not revive older confirmations. An entity that any two listed classifiers call in opposite
 * directions, each at YES or above, counts for nothing on this reply unless the override reads it: the disagreement
 * says the reading is unsafe. An override replaces only the entities, purpose and sarcasm it gives; one that gives
 * stances or purpose makes the reading count as having seen no picture.
 */
export function effective(classified: StoredClassification[], override: Override | null, prompts: readonly string[]): Effective | null {
  const listed = classified.filter((c) => classifierRank(c.classifier) >= 0);
  const preferred = (readings: StoredClassification[]) => prompts.find((v) => readings.some((c) => c.promptVer === v));
  const promptVer = preferred(listed);
  listed.sort((a, b) => Number(b.promptVer === promptVer) - Number(a.promptVer === promptVer) || classifierRank(a.classifier) - classifierRank(b.classifier));
  const best = listed[0];
  if (!best && !override) return null;
  const candidates = [...(best?.candidates ?? [])];
  const stances = { ...best?.answers.stances };
  const overridden = new Set(override?.stances.map((s) => s.key));
  const conflicts: string[] = [];
  const unconfirmed: string[] = [];
  const others = listed.slice(1);
  // Classifiers asked under other glossaries can have candidates the best one was not given.
  for (const key of new Set(listed.flatMap((c) => c.candidates.map((x) => x.key)))) {
    const sides = new Set(listed.map((c) => sideOf(c.answers.stances[key])));
    if (sides.has(1) && sides.has(-1)) {
      delete stances[key];
      if (!overridden.has(key)) conflicts.push(key);
      continue;
    }
    const direction = sideOf(stances[key]);
    if (!direction || overridden.has(key)) continue;
    const peers = others.filter((c) => c.answers.stances[key]);
    const peerPrompt = preferred(peers);
    const readings = peerPrompt === undefined ? peers : peers.filter((c) => c.promptVer === peerPrompt);
    if (readings.length && !readings.some((c) => sideOf(c.answers.stances[key]) === direction)) unconfirmed.push(key);
  }
  for (const s of override?.stances ?? []) {
    if (!candidates.some((c) => c.key === s.key)) candidates.push({ key: s.key, name: s.name });
    stances[s.key] = oneHot(STANCE_OPTIONS, s.stance);
  }
  const sarcasm = override?.sarcasm;
  const strong = best?.answers.strong ? Object.fromEntries(Object.entries(best.answers.strong).filter(([key]) => key in stances && !overridden.has(key))) : null;
  return {
    candidates,
    stances,
    strong,
    purpose: override?.purpose ? oneHot(PURPOSES, override.purpose) : (best?.answers.purpose ?? null),
    sarcasm: sarcasm === null || sarcasm === undefined ? (best?.answers.sarcasm ?? null) : sarcasm ? 1 : 0,
    insult: best?.answers.insult ?? null,
    selfDeclared: best?.answers.selfDeclared ?? null,
    imagesSeen: (best?.imagesSeen ?? false) && !override?.stances.length && !override?.purpose,
    conflicts,
    unconfirmed,
  };
}
