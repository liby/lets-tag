import { labelText, MAX_CARD_POSTS, STYLE_TEXT, type Label, type UserCard } from "@lets-tag/shared";
import { top, YES, type Effective, type Purpose } from "./answers.ts";
import { periodOf } from "./periods.ts";

/**
 * Bump when card computation changes, in this file or in the boundaries of past periods; appending future periods
 * changes no existing card. The extension's settings page shows it as 「<RULE_VER> 版本」.
 */
export const RULE_VER = "S16.2";

// `scripts/op.ts eval` shows where the labeled set says these thresholds misread.
/** self_declared needs more, because a wrong call puts words in someone's mouth. Higher = fewer declarations shown. */
const DECLARED_YES = 0.85;
/** Evidence older than this is ignored. Longer = labels remember older behavior. */
export const MAX_AGE_SEC = 365 * 86400;
/** Replies per thread that count toward one user's stance on one entity. Higher = one argument weighs more. */
const PER_THREAD_CAP = 2;
/**
 * Points, as the browser 查成分 scripts weigh a strong signal above a weak one: with no reply at SUSPECT_P the other way
 * in the period, a reply at SUSPECT_P in one direction scores CLEAR_POINTS, or STRONG_POINTS when the author also feels
 * strongly at SUSPECT_P. SURE_POINTS make a high label, so one strong reply is enough; SUSPECT_POINTS in at least
 * SUSPECT_THREADS threads make a mid one (疑似). A lone mild remark scores too little: a single 粉, a reasoned 黑 or a
 * jab at form is often one remark, not a stance. Higher thresholds = fewer, safer labels. Under a prompt that did not
 * ask how strongly, one 黑 reply that attacks and insults at SUSPECT_P makes a mid label alone: its insult can be aimed
 * at the fans rather than the entity, too little for 实锤. SUSPECT_P sits where the Claude classifiers put plain 黑, 粉
 * and hatred: on a sample of collected replies they reached 0.8 on fewer than half of those Sol read at 0.8 or more.
 */
export const SUSPECT_P = 0.7;
const CARD_ONLY_STRENGTH = 0.6;
const CLEAR_POINTS = 1;
const STRONG_POINTS = 3;
const SURE_POINTS = 3;
const SUSPECT_POINTS = 2;
const SUSPECT_THREADS = 2;
/** A reply counts toward a direction's thread spread when its probability for that direction reaches this. */
const THREAD_P = 0.5;
const MAX_EVIDENCE = 5;
/** Style: minimum classified replies and threads. Higher = fewer style tags. */
const STYLE_MIN_REPLIES = 8;
const STYLE_MIN_THREADS = 3;
/** 端水大师: soft share of argue + mediate + info at least this, insulting replies at most NEUTRAL_MAX_INSULT. Higher share = fewer. */
const NEUTRAL_MIN_REASONED = 0.5;
const NEUTRAL_MAX_INSULT = 0.1;
/** 乐子人: soft share of troll + attack and share of sarcastic replies at least these. Higher = fewer. */
const TROLL_MIN_MOCKING = 0.4;
const TROLL_MIN_SARCASM = 0.3;

export function wilsonLower(p: number, n: number, z = 1.28): number {
  if (n === 0) return 0;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / (1 + z2 / n);
}

/** Minimum Wilson lower bound of the share, soft reply count and threads for each tier. Higher = fewer, safer labels. */
const HIGH = { lb: 0.7, n: 5, threads: 3 };
const MID = { lb: 0.6, n: 5, threads: 2 };

export function tier(share: number, n: number, threads: number): "high" | "mid" | null {
  const lb = wilsonLower(share, n);
  const meets = (t: typeof HIGH) => lb >= t.lb && n >= t.n && threads >= t.threads;
  return meets(HIGH) ? "high" : meets(MID) ? "mid" : null;
}

export interface ReplyRow {
  pid: number;
  tid: number;
  uid: number;
  postdate: number; // unix seconds
  textHash: string; // of own_text, with its picture paths when any are known
  hasImage: boolean;
  classification: Effective | null;
}

export interface AggregateInput {
  rows: ReplyRow[];
  now: number; // unix seconds
  /** `${uid}\u0000${label text}` pairs that reached the feedback threshold. */
  disputed: Set<string>;
  /** Opted-out uids. */
  hidden: Set<number>;
  /** Glossary.teamOf: a renamed team and its successor are one team. */
  teamOf: (key: string) => string;
}

interface Stance {
  pid: number;
  tid: number;
  ps: number;
  po: number;
  /** Unseen pictures can change the meaning, and a human override gives no strength. */
  strength: number;
  unconfirmed: boolean;
  /** Under a prompt that did not ask how strongly: purpose most likely attack and insult at SUSPECT_P, picture seen. */
  insulting: boolean;
}

type Ranked = Label & { key: string; lb: number };
type OnScored = (pid: number, key: string, name: string) => void;

function periodLabels(uid: number, byEntity: Map<string, { name: string; stances: Stance[] }>, disputed: Set<string>, onScored?: OnScored) {
  const labels: Ranked[] = [];
  const cardOnly: Label[] = [];
  for (const [key, { name, stances }] of byEntity) {
    // Per-thread cap: keep the replies most about this entity, whichever direction they lean.
    const perThread = new Map<number, Stance[]>();
    for (const s of stances) {
      const list = perThread.get(s.tid);
      if (list) list.push(s);
      else perThread.set(s.tid, [s]);
    }
    const counted = [...perThread.values()].flatMap((list) =>
      list.sort((a, b) => b.ps + b.po - (a.ps + a.po) || a.pid - b.pid).slice(0, PER_THREAD_CAP),
    );
    const s = counted.reduce((t, x) => t + x.ps, 0);
    const o = counted.reduce((t, x) => t + x.po, 0);
    const n = s + o;
    if (n === 0) continue;
    for (const dir of [1, -1] as const) {
      const p = (x: Stance) => (dir === 1 ? x.ps : x.po);
      const threads = new Set(counted.filter((x) => p(x) >= THREAD_P).map((x) => x.tid)).size;
      const share = (dir === 1 ? s : o) / n;
      const scored = counted.filter((x) => p(x) >= SUSPECT_P);
      // The cap limits how much one thread counts, not which replies can contradict.
      const contradicted = stances.some((x) => (dir === 1 ? x.po : x.ps) >= SUSPECT_P);
      const points = contradicted ? 0 : scored.reduce((t, x) => {
        onScored?.(x.pid, key, name);
        return t + (x.strength >= SUSPECT_P ? STRONG_POINTS : CLEAR_POINTS);
      }, 0);
      const suspected =
        (points >= SUSPECT_POINTS && new Set(scored.map((x) => x.tid)).size >= SUSPECT_THREADS) || (!contradicted && dir === -1 && scored.some((x) => x.insulting));
      const byPoints = points >= SURE_POINTS ? "high" : suspected ? "mid" : null;
      const bySpread = tier(share, n, threads);
      const t = byPoints === "high" || bySpread === "high" ? "high" : (byPoints ?? bySpread);
      const evidence = counted
        .filter((x) => p(x) >= YES)
        .sort((a, b) => p(b) - p(a) || b.pid - a.pid)
        .slice(0, MAX_EVIDENCE)
        .map((x) => x.pid);
      // A label nobody can check against a floor is not shown, however the soft counts add up.
      if (evidence.length === 0) continue;
      if (!t && (contradicted || !scored.some((x) => !x.unconfirmed && x.strength >= CARD_ONLY_STRENGTH))) continue;
      // The card shows whole replies a reader can count, not the soft sums the tier rests on.
      const clear = stances.filter((x) => p(x) >= YES);
      const tentative = clear.length === 1 && clear[0]!.unconfirmed;
      const label: Label = { name, dir, tier: t === "high" && !tentative ? 2 : 1, n: clear.length, evidence };
      if (disputed.has(`${uid}\u0000${labelText(name, dir)}`)) label.disputed = true;
      if (t) labels.push({ ...label, key, lb: wilsonLower(share, n) });
      else cardOnly.push(label);
    }
  }
  labels.sort((a, b) => b.tier - a.tier || b.lb - a.lb || a.name.localeCompare(b.name));
  return { labels, cardOnly };
}

/**
 * Style asks for stances on entities that oppose each other. Without rivalry data, two different teams stand in for
 * that: two players, a player and his own team, or a team under its old and new name do not.
 */
const isTeam = (key: string) => key.startsWith("t:");

/**
 * Each share is over the replies that have that answer: a reply only a person read can leave a field out, and that is
 * unknown, not 0.
 */
function styleOf(classified: ReplyRow[], labels: Ranked[], teamsWithStance: number, teamOf: (key: string) => string): UserCard["style"] {
  const withPurpose = classified.filter((r) => r.classification!.purpose);
  if (withPurpose.length < STYLE_MIN_REPLIES || new Set(withPurpose.map((r) => r.tid)).size < STYLE_MIN_THREADS) return null;
  const mean = (f: (e: Effective) => number | null) => {
    const vs = classified.flatMap((r) => f(r.classification!) ?? []);
    return vs.length ? vs.reduce((t, v) => t + v, 0) / vs.length : null;
  };
  const purpose = (e: Effective, ...opts: Purpose[]) => e.purpose && opts.reduce((t, o) => t + e.purpose![o], 0);
  const atYes = (p: number | null) => (p === null ? null : p >= YES ? 1 : 0);
  const mocking = mean((e) => purpose(e, "troll", "attack"))!;
  const sarcastic = mean((e) => atYes(e.sarcasm));
  const opposed = new Set(labels.filter((l) => l.dir === -1 && isTeam(l.key)).map((l) => teamOf(l.key))).size;
  if (mocking >= TROLL_MIN_MOCKING && sarcastic !== null && sarcastic >= TROLL_MIN_SARCASM && (opposed >= 2 || labels.length === 0)) return "troll";
  const reasoned = mean((e) => purpose(e, "argue", "mediate", "info"))!;
  const insulting = mean((e) => atYes(e.insult));
  if (reasoned >= NEUTRAL_MIN_REASONED && insulting !== null && insulting <= NEUTRAL_MAX_INSULT && labels.length === 0 && teamsWithStance >= 2) return "neutral";
  return null;
}

export function distinctReplies(rows: ReplyRow[]): ReplyRow[] {
  // One text pasted into several threads is one statement: it counts once, where it first appeared.
  const seenText = new Set<string>();
  const classified: ReplyRow[] = [];
  for (const r of [...rows].sort((a, b) => a.postdate - b.postdate || a.pid - b.pid)) {
    if (!r.classification || seenText.has(r.textHash)) continue;
    seenText.add(r.textHash);
    classified.push(r);
  }
  return classified;
}

function card(uid: number, rows: ReplyRow[], disputed: Set<string>, teamOf: (key: string) => string, onScored?: OnScored): UserCard {
  const classified = distinctReplies(rows);
  const periods = new Map<number, Map<string, { name: string; stances: Stance[] }>>();
  const stanceTotal = new Map<string, number>();
  for (const r of classified) {
    const period = periodOf(r.postdate);
    const entities = periods.get(period) ?? new Map();
    periods.set(period, entities);
    const { purpose, insult, stances, strong, candidates, imagesSeen, unconfirmed } = r.classification!;
    const pictureSeen = !r.hasImage || imagesSeen;
    const insulting = !!purpose && top(purpose).option === "attack" && (insult ?? 0) >= SUSPECT_P;
    candidates.forEach((c) => {
      const ps = stances[c.key]?.support ?? 0;
      const po = stances[c.key]?.oppose ?? 0;
      const e = entities.get(c.key) ?? { name: c.name, stances: [] };
      entities.set(c.key, e);
      e.stances.push({
        pid: r.pid, tid: r.tid, ps, po,
        strength: pictureSeen ? (strong?.[c.key] ?? 0) : 0,
        unconfirmed: unconfirmed.includes(c.key),
        insulting: pictureSeen && !strong && insulting,
      });
      stanceTotal.set(c.key, (stanceTotal.get(c.key) ?? 0) + ps + po);
    });
  }

  // A weaker single remark must never displace a label from an earlier period.
  let current: Ranked[] = [];
  let cardOnly: Label[] = [];
  for (const [, entities] of [...periods].sort((a, b) => b[0] - a[0])) {
    const period = periodLabels(uid, entities, disputed, onScored);
    current = period.labels;
    if (current.length) break;
    if (!cardOnly.length) cardOnly = period.cardOnly;
  }

  const teamsWithStance = new Set([...stanceTotal].filter(([key, v]) => isTeam(key) && v >= 1).map(([key]) => teamOf(key))).size;
  let style = styleOf(classified, current, teamsWithStance, teamOf);
  if (style && disputed.has(`${uid}\u0000${STYLE_TEXT[style]}`)) style = null;

  // The floors only: most self-declarations are irony or self-mockery, so whom they declared for is left to their own words.
  const declared = classified
    .filter((r) => (r.classification!.selfDeclared ?? 0) >= DECLARED_YES)
    .slice(-MAX_CARD_POSTS)
    .reverse()
    .map((r) => r.pid);

  const related = new Map<number, number>();
  if (!current.length && !declared.length) {
    for (const r of classified.toReversed()) {
      const { stances, imagesSeen } = r.classification!;
      if (related.has(r.tid) || (r.hasImage && !imagesSeen)) continue;
      if (!Object.values(stances).some((s) => Math.max(s.support, s.oppose) >= YES)) continue;
      related.set(r.tid, r.pid);
      if (related.size === MAX_CARD_POSTS) break;
    }
  }

  return {
    labels: current.map(({ key: _, lb: __, ...l }) => l),
    cardOnly: !current.length && cardOnly.length ? cardOnly : undefined,
    style,
    declared,
    related: related.size ? [...related.values()] : undefined,
    activity: { replies: rows.length, classified: rows.filter((r) => r.classification).length },
  };
}

/** Builds every user's card from quorum-reached replies and what aggregation reads of each (answers.ts `effective`). */
export function aggregate({ rows, now, disputed, hidden, teamOf }: AggregateInput, onScored?: OnScored): Map<number, UserCard> {
  const byUser = new Map<number, ReplyRow[]>();
  for (const r of rows) {
    if (hidden.has(r.uid) || r.postdate < now - MAX_AGE_SEC) continue;
    const list = byUser.get(r.uid);
    if (list) list.push(r);
    else byUser.set(r.uid, [r]);
  }
  const out = new Map<number, UserCard>();
  for (const uid of [...byUser.keys()].sort((a, b) => a - b)) out.set(uid, card(uid, byUser.get(uid)!, disputed, teamOf, onScored));
  return out;
}
