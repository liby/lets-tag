import { defineBackground } from "wxt/utils/define-background";
import { browser } from "wxt/browser";
import { storage } from "wxt/utils/storage";
import { z } from "zod";
import {
  InstallChallenge,
  InstallResponse,
  ReadTokenResponse,
  solvePow,
  ThreadHot,
  type ThreadObservation,
  UsersResponse,
} from "@lets-tag/shared";
import { API_BASE, LOOKUP_CACHE_MS, LOOKUP_WAIT_MS } from "../lib/config.ts";
import type { LookupUser, Request, Responses } from "../lib/messages.ts";
import { enqueue, serialUpdates, settle, takeDue, type QueuedPage } from "../lib/queue.ts";
import { lastLookup, settings, type Settings } from "../lib/settings.ts";

const queueItem = storage.defineItem<QueuedPage[]>("local:queue", { fallback: [] });
const THREAD_CACHE_MS = 5 * 60_000;
const READ_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 500;

// The service worker can stop at any time. Only hot replies are cached per wake. User lookups live in storage.session.
const threadCache = new Map<string, { at: number; hot: ThreadHot }>();

async function request(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const data: unknown = res.status === 200 ? await res.json() : null;
  return { ok: res.ok, status: res.status, data };
}

const timedRead = (url: string, init?: RequestInit) => request(url, { ...init, signal: AbortSignal.timeout(READ_TIMEOUT_MS) });

async function withRetry(send: () => ReturnType<typeof request>) {
  const res = await send().catch(() => null);
  if (res && res.status < 500) return res;
  await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
  return send();
}

const json = (body: unknown, headers?: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/json", ...headers },
  body: JSON.stringify(body),
});

function client(kind: "install" | "read-token") {
  const saved = storage.defineItem<string>(kind === "install" ? "local:token" : "local:readToken");
  const schema = kind === "install" ? InstallResponse : ReadTokenResponse;
  const path = `${API_BASE}/v1/${kind}`;
  let pending: Promise<string> | null = null;

  async function prove() {
    const call = kind === "install" ? request : timedRead;
    const res = await call(`${path}/challenge`);
    if (!res.ok) return res;
    const { challenge, difficulty } = InstallChallenge.parse(res.data);
    const nonce = await solvePow(challenge, difficulty);
    return call(path, json({ challenge, nonce }));
  }

  async function issue(): Promise<string> {
    // The server may have redeemed the challenge before its response was lost.
    const issued = kind === "install" ? await prove() : await withRetry(prove);
    if (!issued.ok) throw new Error(`${kind} ${issued.status}`);
    const { token } = schema.parse(issued.data);
    await saved.setValue(token);
    return token;
  }

  async function token(rejected?: string): Promise<string> {
    const current = await saved.getValue();
    if (current && current !== rejected) return current;
    pending ??= issue().finally(() => (pending = null));
    return pending;
  }

  async function post(route: string, body: unknown, stillWanted?: () => Promise<boolean>) {
    const signal = kind === "read-token" ? AbortSignal.timeout(LOOKUP_WAIT_MS) : undefined;
    const send = async (value: string) => {
      // The reader may have withdrawn consent while the proof of work ran.
      if (stillWanted && !(await stillWanted())) return null;
      const init = json(body, { authorization: `Bearer ${value}` });
      const url = `${API_BASE}${route}`;
      return signal ? withRetry(() => request(url, { ...init, signal })) : request(url, init);
    };
    const value = await token();
    const res = await send(value);
    return res?.status === 401 ? send(await token(value)) : res;
  }
  return { token, post };
}

const install = client("install");
const reader = client("read-token");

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
  const last = await lastLookup.getValue();
  s ??= await settings.getValue();
  return s.upload && last?.collect !== false ? s.boards : [];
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
    const res = await install.post("/v1/observe", { batch: due.map((q) => q.obs) }, stillWanted);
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

type Cache = Record<string, { expires: number; user: LookupUser }>;

async function cached(uids: number[]): Promise<Responses["cached"]> {
  const cache = await browser.storage.session.get<Cache>(uids.map(String));
  const users: Responses["cached"] = {};
  for (const uid of uids) {
    const hit = cache[uid];
    if (hit && hit.expires > Date.now()) users[uid] = hit.user;
  }
  return users;
}

async function lookup(uids: number[]): Promise<Responses["lookup"]> {
  const users: Responses["lookup"] = {};
  try {
    const res = await reader.post("/v1/users/lookup", { uids });
    if (!res?.ok) return users;
    const { table, collect, users: found } = UsersResponse.parse(res.data);
    await lastLookup.setValue({ table, collect });
    const expires = Date.now() + LOOKUP_CACHE_MS;
    const fresh: Cache = {};
    for (const uid of uids) {
      const entry = found[uid];
      const user = { card: entry?.card ?? null, former: entry?.names?.former ?? [] };
      users[uid] = user;
      fresh[uid] = { user, expires };
    }
    await browser.storage.session.set(fresh);
  } catch {
    // Missing keys stay unknown, distinct from a successful lookup with no card.
  }
  return users;
}

async function expireUsers(): Promise<void> {
  const cache = await browser.storage.session.get<Cache>();
  const now = Date.now();
  const expired = Object.keys(cache).filter((uid) => cache[uid]!.expires <= now);
  if (expired.length) await browser.storage.session.remove(expired);
}

async function thread(tid: number, pids: number[]): Promise<ThreadHot | null> {
  const init = json({ tid, pids });
  const hit = threadCache.get(init.body);
  if (hit && Date.now() - hit.at < THREAD_CACHE_MS) return hit.hot;
  try {
    // No install or read token: hot replies must not tie a reader to the threads they read.
    const res = await withRetry(() => timedRead(`${API_BASE}/v1/threads/hot`, init));
    if (!res.ok) return null;
    const hot = ThreadHot.parse(res.data);
    threadCache.set(init.body, { at: Date.now(), hot });
    return hot;
  } catch {
    return null;
  }
}

async function post(path: string, body: unknown): Promise<boolean> {
  try {
    return (await install.post(path, body))?.ok ?? false;
  } catch {
    return false;
  }
}

async function handle(msg: Request): Promise<Responses[Request["type"]]> {
  switch (msg.type) {
    case "cached":
      return cached(msg.uids);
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
    if (alarm.name === "flush") {
      void flushQueue();
      void expireUsers();
    }
  });

  // Firefox drops alarms on restart.
  void browser.alarms.get("flush").then((alarm) => {
    if (!alarm) void browser.alarms.create("flush", { periodInMinutes: 1 });
  });
  browser.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === "update") {
      void storage.removeItems(["local:table", { key: "local:sync", options: { removeMeta: true } }]);
      void browser.alarms.clear("sync");
    }
    void reader.token().catch(() => {});
    // Store policy: nothing is uploaded before the reader agrees to the disclosure, which this page shows.
    if (reason === "install") void browser.tabs.create({ url: browser.runtime.getURL("/welcome.html") });
  });
});
