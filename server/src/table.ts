import { isDeepStrictEqual } from "node:util";
import { DISPUTE_INSTALLS, nameKey, type UserCard, type UsersResponse } from "@lets-tag/shared";
import { aggregate, MAX_AGE_SEC, RULE_VER } from "./aggregate.ts";
import type { Quorum } from "./config.ts";
import type { Db } from "./db/client.ts";
import { currentCards, disputedLabels, latestVersion, optedOutUids, publish, qualifiedNames, replyRows, type Version } from "./db/queries/cards.ts";

export const TABLE_EVERY_MS = 10 * 60_000;
const KEEP_VERSIONS_SEC = 48 * 3600;

type Names = NonNullable<UsersResponse["users"][string]["names"]>;

export function hideDisputed(cards: Map<number, UserCard>) {
  for (const card of cards.values()) {
    card.labels = card.labels.filter((label) => !label.disputed);
    if (card.cardOnly) card.cardOnly = card.cardOnly.filter((label) => !label.disputed);
  }
  return cards;
}

export class TableStore {
  private db: Db;
  private version: Version | null = null;
  private cards = new Map<number, UserCard>();
  private names = new Map<number, Names>();
  private byName = new Map<string, Set<number>>();
  private withdrawn = new Set<number>();

  constructor(db: Db) {
    this.db = db;
  }

  get ready(): boolean {
    return this.version !== null;
  }

  async generate(opts: { quorum: Quorum; collect: boolean; nowSec: number; glossaryVer: string; teamOf: (key: string) => string }): Promise<string> {
    const { quorum, collect, nowSec, glossaryVer, teamOf } = opts;
    const db = this.db;
    const [rows, disputed, hidden, currentRows, latest, sightings] = await Promise.all([
      replyRows(db, quorum, nowSec - MAX_AGE_SEC, glossaryVer),
      disputedLabels(db, DISPUTE_INSTALLS),
      optedOutUids(db, nowSec),
      currentCards(db),
      latestVersion(db),
      qualifiedNames(db, quorum),
    ]);
    const cards = aggregate({ rows, now: nowSec, disputed, hidden, teamOf });
    const current = new Map(currentRows.map((r) => [r.uid, JSON.stringify(r.card)]));
    const changes: { uid: number; card: UserCard | null }[] = [];
    for (const [uid, card] of cards) if (current.get(uid) !== JSON.stringify(card)) changes.push({ uid, card });
    for (const uid of current.keys()) if (!cards.has(uid) && !hidden.has(uid)) changes.push({ uid, card: null });

    const names = new Map<number, Names>();
    for (const { uid, name, lastSeen } of sightings) {
      if (hidden.has(uid)) continue;
      const known = names.get(uid);
      if (known) known.former.push(name);
      else names.set(uid, { current: name, former: [], seen_at: Math.floor(lastSeen.getTime() / 1000) });
    }
    // A card can reappear after an opt-out expires without any change on disk.
    const sameCards = !changes.length && !this.withdrawn.size && cards.size === this.cards.size;
    if (this.version?.collect === collect && sameCards && isDeepStrictEqual(names, this.names)) return this.version.version;

    const generatedAt = Math.max(nowSec, (latest?.generatedAt ?? 0) + 1);
    const version = new Date(generatedAt * 1000).toISOString().replace(/\D/g, "").slice(0, 14);
    const next = { version, generatedAt, collect };
    await publish(db, next, changes, nowSec - KEEP_VERSIONS_SEC);

    // An opt-out may have committed while generation was reading or publishing.
    for (const uid of this.withdrawn) {
      cards.delete(uid);
      names.delete(uid);
    }
    this.withdrawn.clear();
    hideDisputed(cards);
    this.byName.clear();
    for (const [uid, { current, former }] of names) {
      for (const name of [current, ...former]) {
        const key = nameKey(name);
        const uids = this.byName.get(key) ?? new Set<number>();
        uids.add(uid);
        this.byName.set(key, uids);
      }
    }
    this.version = next;
    this.cards = cards;
    this.names = names;
    return version;
  }

  hide(uid: number): void {
    this.withdrawn.add(uid);
    this.cards.delete(uid);
    const names = this.names.get(uid);
    if (!names) return;
    this.names.delete(uid);
    for (const key of new Set([names.current, ...names.former].map(nameKey))) {
      const uids = this.byName.get(key)!;
      uids.delete(uid);
      if (!uids.size) this.byName.delete(key);
    }
  }

  lookup(query: number[] | string): UsersResponse | null {
    if (!this.version) return null;
    const { version, generatedAt, collect } = this.version;
    const uids = typeof query === "string" ? this.byName.get(nameKey(query)) ?? [] : query;
    const users: UsersResponse["users"] = {};
    for (const uid of uids) {
      const card = this.cards.get(uid) ?? null;
      const names = this.names.get(uid) ?? null;
      if (card || names) users[uid] = { card, names };
    }
    return { table: { version, generated_at: generatedAt, rule_ver: RULE_VER }, collect, users };
  }
}
