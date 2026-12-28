import { createHash } from "node:crypto";
import type { Candidate, Glossary, GlossaryEntry } from "./glossary.ts";

/** A floor a classifier answers for, as the server stores its classification. */
export interface Target {
  pid: number;
  contentHash: string;
  termsHash: string;
  candidates: Candidate[];
}

export interface Floor {
  /** `F1`, `F2`… in thread order within the slice. */
  ref: string;
  /** Never shown to a classifier (prompt.ts picks what is). */
  pid: number;
  uid: number;
  lou: number | null;
  /** `A`, `B`… per slice, so no uid or nickname reaches a model. */
  author: string;
  /** The quoting version for a context floor. Older frozen slices have only the target's hash. */
  quotingHash?: string;
  /** `uids`: every author named for the quote, one when known; like `uid`, never shown to a classifier. */
  quote: { ref: string | null; uids: number[]; text: string; images: string[] } | null;
  text: string;
  /** NGA attachment paths of the pictures in `text`, in order. */
  images: string[];
  target: Target | null;
}

/**
 * What a classifier is shown at once: part of one thread. `reply` floors are stored replies with the floors around them
 * as context; `hot` floors are hot replies as the hot reply box shows them, without quotes; `title` has no floors and
 * asks only whether the title makes a claim.
 */
export interface Slice {
  /** Only on a copy read from the labeled set. Never part of the stored text or the model input. */
  frozen?: { pid: number; hash: string; revision: string };
  kind: "reply" | "hot" | "title";
  tid: number;
  fid: number;
  subject: string;
  subjectHash: string;
  opExcerpt: string | null;
  /** Every author named for the opening post, one when known; like a floor's `uid`, never shown to a classifier. */
  opUids: number[];
  glossary: GlossaryEntry[];
  /** Description of every candidate in the slice, by key. */
  entities: Record<string, string>;
  floors: Floor[];
}

/** Every author whose words `s` shows, as far as anyone named them: its floors', their quotes' and the opening post's. */
export function sliceAuthors(s: Slice): number[] {
  return [...new Set([...s.opUids, ...s.floors.flatMap((f) => [f.uid, ...(f.quote?.uids ?? [])])])];
}

/** Look up later attributions without sending the text back to the server. */
export function sliceContext(s: Slice) {
  return {
    ...(s.frozen && { frozen: s.frozen }),
    tid: s.opExcerpt !== null || s.opUids.length || s.floors.some(f => f.pid === 0) ? s.tid : null,
    quotes: s.floors.flatMap(f => f.quote ? [{ pid: f.pid, uid: f.uid, hash: f.target?.contentHash ?? f.quotingHash ?? null }] : []),
  };
}

/**
 * Whether every author `s` shows is known, so a labeled item frozen from it can be dropped when any of them opts out.
 * The title is the opening post's author's too, so it needs that author even where no excerpt is shown.
 */
export function authorsKnown(s: Slice): boolean {
  return s.opUids.length === 1 && s.floors.every((f) => !f.quote || f.quote.uids.length === 1);
}

export interface FloorRow {
  pid: number;
  contentHash: string;
  uid: number;
  lou: number | null;
  postdate: number; // unix seconds
  ownText: string;
  quotedText: string | null;
  quotedPid: number | null;
  /** Every author named for the quote. */
  quotedUids: number[];
  images: string[];
  quotedImages: string[];
  /** The floor quotes someone who opted out, and the quote is left out until they opt back in. */
  quoteHidden?: boolean;
}

export interface ThreadHead {
  tid: number;
  fid: number;
  subject: string;
  subjectHash: string;
  opExcerpt: string | null;
  opUids: number[];
}

/** Floors before each target shown as context: what it most likely answers when it quotes nobody. */
const CONTEXT_BEFORE = 2;
/** The author's other floors in the thread shown with each target. */
const SAME_AUTHOR = 3;
/** Targets and floors per slice; a thread with more pending replies takes several slices. */
export const MAX_TARGETS = 8;
const MAX_FLOORS = 24;
const MAX_SLICE_GLOSSARY = 30;

const sha = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 16);

/**
 * What one reply is asked with: its candidates and the glossary entries that explain it. `termsHash` covers everything
 * of the glossary the classifier reads about the reply, candidate descriptions included.
 */
export function targetOf(g: Glossary, subject: string, r: { pid: number; contentHash: string; ownText: string; quotedText: string | null }): Target & { glossary: GlossaryEntry[] } {
  const candidates = g.candidates(subject, r.ownText, r.quotedText);
  const glossary = g.glossaryFor(subject, r.ownText, r.quotedText);
  const described = candidates.map((c) => g.describe(c.key));
  return { pid: r.pid, contentHash: r.contentHash, candidates, glossary, termsHash: sha(JSON.stringify([candidates, glossary, described])) };
}

/** `A`…`Z`, then `A1`…: one letter per author, in the order they first appear. */
function aliaser(): (uid: number) => string {
  const aliases = new Map<number, string>();
  return (uid) => {
    let a = aliases.get(uid);
    if (!a) {
      const n = aliases.size;
      a = String.fromCharCode(65 + (n % 26)) + (n >= 26 ? String(Math.floor(n / 26)) : "");
      aliases.set(uid, a);
    }
    return a;
  };
}

const order = (a: FloorRow, b: FloorRow) => (a.lou ?? Infinity) - (b.lou ?? Infinity) || a.postdate - b.postdate || a.pid - b.pid;

function head(t: ThreadHead, kind: Slice["kind"]): Omit<Slice, "glossary" | "entities" | "floors"> {
  return { kind, tid: t.tid, fid: t.fid, subject: t.subject, subjectHash: t.subjectHash, opExcerpt: t.opExcerpt, opUids: t.opUids };
}

function finish(g: Glossary, s: Omit<Slice, "glossary" | "entities" | "floors">, floors: Floor[], glossaries: GlossaryEntry[][]): Slice {
  const glossary = [...new Map(glossaries.flat().map((e) => [e.词, e])).values()].slice(0, MAX_SLICE_GLOSSARY);
  const entities = Object.fromEntries(floors.flatMap((f) => f.target?.candidates ?? []).map((c) => [c.key, g.describe(c.key)]));
  return { ...s, glossary, entities, floors };
}

/**
 * One slice of `targets` (at most MAX_TARGETS, all in thread `t`) with the floors around them from `rows`, the thread's
 * stored floors whose authors have not opted out, without quotes of authors who have. A target's own floor always comes
 * first in the floor cap, then what it quotes, then the floors before it, then its author's other floors.
 */
export function replySlice(g: Glossary, t: ThreadHead, rows: FloorRow[], targets: FloorRow[]): Slice {
  const sorted = [...rows].sort(order);
  const byPid = new Map(sorted.map((r) => [r.pid, r]));
  const wanted: FloorRow[] = [...targets];
  for (const x of targets) if (x.quotedPid !== null && byPid.has(x.quotedPid)) wanted.push(byPid.get(x.quotedPid)!);
  for (const x of targets) {
    const i = sorted.findIndex((r) => r.pid === x.pid);
    wanted.push(...sorted.slice(Math.max(0, i - CONTEXT_BEFORE), Math.max(0, i)));
  }
  for (const x of targets) wanted.push(...sorted.filter((r) => r.uid === x.uid && r.pid !== x.pid).slice(-SAME_AUTHOR));
  const kept = [...new Map(wanted.map((r) => [r.pid, r])).values()].slice(0, MAX_FLOORS).sort(order);

  const alias = aliaser();
  const refOf = new Map(kept.map((r, i) => [r.pid, `F${i + 1}`]));
  const targetPids = new Set(targets.map((x) => x.pid));
  const glossaries: GlossaryEntry[][] = [];
  const floors = kept.map((r): Floor => {
    let target: Target | null = null;
    if (targetPids.has(r.pid)) {
      const { glossary, ...tg } = targetOf(g, t.subject, r);
      glossaries.push(glossary);
      target = tg;
    }
    return {
      ref: refOf.get(r.pid)!,
      pid: r.pid,
      uid: r.uid,
      lou: r.lou,
      author: alias(r.uid),
      ...(!target && r.quotedText !== null ? { quotingHash: r.contentHash } : {}),
      quote: r.quotedText === null ? null : { ref: (r.quotedPid !== null && refOf.get(r.quotedPid)) || null, uids: r.quotedUids, text: r.quotedText, images: r.quotedImages },
      text: r.ownText,
      images: r.images,
      target,
    };
  });
  return finish(g, head(t, "reply"), floors, glossaries);
}

export interface HotRow {
  pid: number;
  contentHash: string;
  uid: number;
  text: string;
}

/**
 * Hot replies of one thread as the hot reply box shows them: no quotes, and no other floors around them. Each is asked
 * toward_op whatever the title, so the reader, who uses it only under a claiming title, never waits for it.
 */
export function hotSlice(g: Glossary, t: ThreadHead, hot: HotRow[]): Slice {
  const alias = aliaser();
  const glossaries: GlossaryEntry[][] = [];
  const floors = hot.map((h, i): Floor => {
    const { glossary, ...target } = targetOf(g, t.subject, { pid: h.pid, contentHash: h.contentHash, ownText: h.text, quotedText: null });
    glossaries.push(glossary);
    return { ref: `F${i + 1}`, pid: h.pid, uid: h.uid, lou: null, author: alias(h.uid), quote: null, text: h.text, images: [], target };
  });
  return finish(g, head(t, "hot"), floors, glossaries);
}

export function titleSlice(g: Glossary, t: ThreadHead): Slice {
  return finish(g, head(t, "title"), [], []);
}
