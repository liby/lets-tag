import { DISPUTE_INSTALLS, type LabelDelta, type LabelTable, type UserCard } from "@lets-tag/shared";
import { aggregate, MAX_AGE_SEC, RULE_VER } from "./aggregate.ts";
import type { Quorum } from "./config.ts";
import type { Db } from "./db/client.ts";
import { changesSince, currentCards, disputedLabels, fullTable, latestVersion, optedOutUids, publish, replyRows, type Version } from "./db/queries/cards.ts";

/** How often cards are recomputed. */
export const TABLE_EVERY_MS = 10 * 60_000;
/** Delta bases are kept this long; a client with an older version refetches the full table. */
const KEEP_VERSIONS_SEC = 48 * 3600;

/** `YYYYMMDDHHmmss` in UTC: sorts as text in time order. */
function versionOf(unixSec: number): string {
  return new Date(unixSec * 1000).toISOString().replace(/\D/g, "").slice(0, 14);
}

/**
 * Recomputes every card, writes the ones that changed, and records a new version when anything (cards or the
 * collect switch) changed. Returns the latest version either way.
 */
export async function generateTable(db: Db, opts: { quorum: Quorum; collect: boolean; nowSec: number; glossaryVer: string; teamOf: (key: string) => string }): Promise<string> {
  const { quorum, collect, nowSec, glossaryVer, teamOf } = opts;
  const [rows, disputed, hidden, currentRows, latest] = await Promise.all([
    replyRows(db, quorum, nowSec - MAX_AGE_SEC, glossaryVer),
    disputedLabels(db, DISPUTE_INSTALLS),
    optedOutUids(db, nowSec),
    currentCards(db),
    latestVersion(db),
  ]);
  const cards = aggregate({ rows, now: nowSec, disputed, hidden, teamOf });
  const current = new Map(currentRows.map((r) => [r.uid, JSON.stringify(r.card)]));
  const changes: { uid: number; card: UserCard | null }[] = [];
  for (const [uid, card] of cards) if (current.get(uid) !== JSON.stringify(card)) changes.push({ uid, card });
  for (const uid of current.keys()) if (!cards.has(uid)) changes.push({ uid, card: null });
  if (latest && changes.length === 0 && latest.collect === collect) return latest.version;

  const generatedAt = Math.max(nowSec, (latest?.generatedAt ?? 0) + 1);
  const version = versionOf(generatedAt);
  await publish(db, { version, generatedAt, collect }, changes, nowSec - KEEP_VERSIONS_SEC);
  return version;
}

type Body = { version: string; body: string };

const header = (v: Version) => ({ version: v.version, rule_ver: RULE_VER, generated_at: v.generatedAt, collect: v.collect });

/** Serves the published table; full and delta bodies are cached per version, since a version never changes. */
export class TableStore {
  private full: Body | null = null;
  private deltas = new Map<string, Body>();
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  async fullTable(): Promise<Body | null> {
    const latest = await latestVersion(this.db);
    if (!latest) return null;
    if (this.full?.version === latest.version) return this.full;
    const t = await fullTable(this.db);
    if (!t) return null;
    const table: LabelTable = { ...header(t.v), users: Object.fromEntries(t.cards.map((r) => [r.uid, r.card])) };
    this.full = { version: t.v.version, body: JSON.stringify(table) };
    return this.full;
  }

  /** Null when `since` is unknown or already pruned: the client then refetches the full table. */
  async delta(since: string): Promise<Body | null> {
    const latest = await latestVersion(this.db);
    if (!latest) return null;
    const cached = this.deltas.get(`${since}\u0000${latest.version}`);
    if (cached) return cached;
    const d = await changesSince(this.db, since);
    if (!d) return null;
    const delta: LabelDelta = { base: since, ...header(d.v), users: Object.fromEntries(d.changes.map((r) => [r.uid, r.card])) };
    const body = { version: d.v.version, body: JSON.stringify(delta) };
    if (this.deltas.size > 200) this.deltas.clear();
    this.deltas.set(`${since}\u0000${d.v.version}`, body);
    return body;
  }
}
