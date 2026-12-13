import { defineBackground } from "wxt/utils/define-background";
import { browser } from "wxt/browser";
import { storage } from "wxt/utils/storage";
import { z } from "zod";
import {
  InstallChallenge,
  InstallResponse,
  LabelDelta,
  LabelTable,
  solvePow,
  ThreadHot,
  type ThreadObservation,
  type UserCard,
} from "@lets-tag/shared";
import { API_BASE } from "../lib/config.ts";
import type { Request, Responses, TableMeta } from "../lib/messages.ts";
import { enqueue, serialUpdates, settle, takeDue, type QueuedPage } from "../lib/queue.ts";
import { settings, type Settings } from "../lib/settings.ts";
import { applyDelta } from "../lib/sync.ts";

const tokenItem = storage.defineItem<string | null>("local:token", { fallback: null });
const tableItem = storage.defineItem<LabelTable | null>("local:table", { fallback: null });
/** `full`: last successful full download; `ok`: whether the last sync of either kind succeeded. */
const syncItem = storage.defineItem<{ full: number; ok: boolean }>("local:sync", {
  fallback: { full: 0, ok: false },
  version: 2,
  // Older clients kept the table version but stripped new card fields that a delta won't restore.
  migrations: { 2: (last) => ({ ...last, full: 0 }) },
});
const queueItem = storage.defineItem<QueuedPage[]>("local:queue", { fallback: [] });

const FULL_REFRESH_MS = 24 * 3600_000;
const THREAD_CACHE_MS = 5 * 60_000;

// The service worker can be stopped at any time (Chrome: ~30 s idle), so everything that must survive lives in storage;
// these are per-wake caches only.
let table: LabelTable | null = null;
const threadCache = new Map<string, { at: number; hot: ThreadHot | null }>();
let installing: Promise<string> | null = null;

async function loadTable(): Promise<LabelTable | null> {
  table ??= await tableItem.getValue();
  return table;
}

async function token(): Promise<string> {
  const saved = await tokenItem.getValue();
  if (saved) return saved;
  installing ??= (async () => {
    const ch = InstallChallenge.parse(await (await fetch(`${API_BASE}/v1/install/challenge`)).json());
    const nonce = await solvePow(ch.challenge, ch.difficulty);
    const res = await fetch(`${API_BASE}/v1/install`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ challenge: ch.challenge, nonce }),
    });
    if (!res.ok) throw new Error(`install ${res.status}`);
    const { token } = InstallResponse.parse(await res.json());
    await tokenItem.setValue(token);
    return token;
  })().finally(() => {
    installing = null;
  });
  return installing;
}

/**
 * `stillWanted` runs right before each send, after any wait for a token (the first one takes a proof of work), so a
 * request withdrawn meanwhile resolves to null instead of going out.
 */
async function api(path: string, init: RequestInit = {}, stillWanted?: () => Promise<boolean>): Promise<Response | null> {
  const send = async () => {
    const authorization = `Bearer ${await token()}`;
    if (stillWanted && !(await stillWanted())) return null;
    return fetch(`${API_BASE}${path}`, { ...init, headers: { "content-type": "application/json", authorization, ...init.headers } });
  };
  let res = await send();
  if (res?.status === 401) {
    await tokenItem.setValue(null); // the token no longer verifies (the server's secret changed); get a new one once
    res = await send();
  }
  return res;
}

/** Hourly delta on top of the daily full table; falls back to the full table when the server no longer has our base. */
async function syncTable(): Promise<void> {
  const current = await loadTable();
  const last = await syncItem.getValue();
  try {
    let next: LabelTable | null = null;
    let full = last.full;
    if (current && Date.now() - last.full < FULL_REFRESH_MS) {
      const res = await fetch(`${API_BASE}/v1/table/delta?since=${encodeURIComponent(current.version)}`);
      if (res.ok) next = applyDelta(current, LabelDelta.parse(await res.json()));
      else if (res.status !== 404) throw new Error(`delta ${res.status}`);
    }
    if (!next) {
      const res = await fetch(`${API_BASE}/v1/table`);
      if (!res.ok) throw new Error(`table ${res.status}`);
      next = LabelTable.parse(await res.json());
      full = Date.now();
    }
    table = next;
    await tableItem.setValue(next);
    await syncItem.setValue({ full, ok: true });
  } catch (e) {
    console.warn("[lets-tag] table sync failed", e);
    await syncItem.setValue({ ...last, ok: false });
  }
}

const updateQueue = serialUpdates(
  () => queueItem.getValue(),
  (queue) => queueItem.setValue(queue),
);
// Seed and e2e runs edit queued views from outside (e2e/launch.ts); they must not interleave with uploads settling.
if (import.meta.env.MODE !== "production") Object.assign(globalThis, { updateQueue });

/**
 * The boards whose pages may be uploaded now: none unless both the user's setting and the server's collect switch
 * allow uploading. Checked again at send time.
 */
async function uploadBoards(s?: Settings): Promise<number[]> {
  const t = await loadTable();
  s ??= await settings.getValue();
  return s.upload && (!t || t.collect) ? s.boards : [];
}

/**
 * Pages switched off while they waited, by the upload switch or their board's, are never sent. A settings change
 * passes its own value: reading the setting again could already see it switched back on. It runs in turn with
 * enqueueing, so a page being queued as uploading is switched off is either dropped here or not queued at all.
 */
const dropUnwanted = (s?: Settings) =>
  updateQueue(async (queue) => {
    const boards = await uploadBoards(s);
    const wanted = (q: QueuedPage) => boards.includes(q.obs.fid);
    return queue.every(wanted) ? queue : queue.filter(wanted);
  });

async function flushQueue(): Promise<void> {
  await dropUnwanted();
  const due = takeDue(await queueItem.getValue(), Date.now());
  if (due.length === 0) return;
  // The same views must still be queued: one dropped while uploading was off stays withdrawn after it is back on.
  const stillWanted = async () => {
    const boards = await uploadBoards();
    const queue = await queueItem.getValue();
    return due.every((q) => boards.includes(q.obs.fid) && queue.some((x) => x.key === q.key && x.viewed === q.viewed));
  };
  let ok = false;
  try {
    const res = await api("/v1/observe", { method: "POST", body: JSON.stringify({ batch: due.map((q) => q.obs) }) }, stillWanted);
    if (!res) return dropUnwanted(); // pages of boards still on wait for the next flush
    // A 4xx other than rate limiting means the batch itself is unacceptable; retrying would only repeat it.
    ok = res.ok || (res.status >= 400 && res.status < 500 && res.status !== 429);
  } catch (e) {
    console.warn("[lets-tag] upload failed", e);
  }
  await updateQueue((queue) => settle(queue, due, ok, Date.now()));
}

async function observe(obs: ThreadObservation): Promise<void> {
  await updateQueue(async (queue) => ((await uploadBoards()).includes(obs.fid) ? enqueue(queue, obs, Date.now()) : queue));
}

async function lookup(uids: number[]): Promise<Responses["lookup"]> {
  const t = await loadTable();
  const sync = await syncItem.getValue();
  const cards: Record<string, UserCard> = {};
  for (const uid of uids) {
    const card = t?.users[String(uid)];
    if (card) cards[uid] = card;
  }
  const meta: TableMeta = { rule_ver: t?.rule_ver ?? null, generated_at: t?.generated_at ?? null, synced: sync.ok };
  return { cards, meta };
}

async function thread(tid: number, pids: number[]): Promise<ThreadHot | null> {
  const path = `/v1/thread/${tid}?pids=${pids.join(",")}`;
  const hit = threadCache.get(path);
  if (hit && Date.now() - hit.at < THREAD_CACHE_MS) return hit.hot;
  try {
    // No install token: reading hot replies must not tie this install to the threads it reads.
    const res = await fetch(`${API_BASE}${path}`);
    const hot = res.ok ? ThreadHot.parse(await res.json()) : null;
    threadCache.set(path, { at: Date.now(), hot });
    return hot;
  } catch {
    return null;
  }
}

async function post(path: string, body: unknown): Promise<boolean> {
  try {
    return (await api(path, { method: "POST", body: JSON.stringify(body) }))?.ok ?? false;
  } catch {
    return false;
  }
}

async function handle(msg: Request): Promise<Responses[Request["type"]]> {
  switch (msg.type) {
    case "lookup":
      return lookup(msg.uids);
    case "observe":
      await observe(msg.obs);
      return null;
    case "thread":
      return thread(msg.tid, msg.pids);
    case "feedback":
      return post("/v1/feedback", msg.req);
    case "optout":
      return post("/v1/optout", { uid: msg.uid });
  }
}

export default defineBackground(() => {
  // Extension contexts forbid eval, so zod's JIT probe would only leave a CSP violation report behind.
  z.config({ jitless: true });
  settings.watch((s) => void dropUnwanted(s));

  browser.runtime.onMessage.addListener((msg: Request, _sender, sendResponse) => {
    handle(msg).then(sendResponse, (e) => {
      console.warn("[lets-tag]", msg.type, e);
      sendResponse(null);
    });
    return true; // keeps the channel open for the async response
  });

  browser.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name === "sync") void syncTable();
    if (alarm.name === "flush") void flushQueue();
  });

  // Firefox drops alarms on restart, so make sure both exist whenever the background wakes.
  for (const [name, periodInMinutes] of [["sync", 60], ["flush", 1]] as const) {
    void browser.alarms.get(name).then((a) => {
      if (!a) void browser.alarms.create(name, { periodInMinutes });
    });
  }
  browser.runtime.onInstalled.addListener(({ reason }) => {
    void syncTable();
    // Store policy: nothing is uploaded before the reader agrees to the disclosure, which this page shows.
    if (reason === "install") void browser.tabs.create({ url: browser.runtime.getURL("/welcome.html") });
  });
  browser.runtime.onStartup.addListener(() => void syncTable());
});
