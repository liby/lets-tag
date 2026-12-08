import { OBSERVE_MAX_THREADS, type ThreadObservation } from "@lets-tag/shared";

export interface QueuedPage {
  key: string; // `${tid}:${page}`
  due: number; // ms epoch
  viewed: number; // ms epoch of the view `obs` comes from; stays on this device
  obs: ThreadObservation;
}

/** Uploads wait a random delay in this range so the server cannot line them up with what someone is reading right now. */
export const DELAY_MS: [number, number] = [5 * 60_000, 15 * 60_000];
export const RETRY_MS = 10 * 60_000;
const MAX_QUEUE = 200;

/** Adds a page view. A page already waiting takes the newer view and a new delay, so no view is sent sooner than DELAY_MS[0] after it. */
export function enqueue(queue: QueuedPage[], obs: ThreadObservation, now: number, random = Math.random): QueuedPage[] {
  const key = `${obs.tid}:${obs.page}`;
  const due = now + DELAY_MS[0] + Math.floor(random() * (DELAY_MS[1] - DELAY_MS[0]));
  return [...queue.filter((q) => q.key !== key), { key, due, viewed: now, obs }].slice(-MAX_QUEUE);
}

/**
 * Runs read-modify-write updates of a stored value one at a time, so updates racing across awaits don't overwrite each
 * other. An update that returns the value it was given writes nothing.
 */
export function serialUpdates<T>(get: () => Promise<T>, set: (value: T) => Promise<void>) {
  let last: Promise<unknown> = Promise.resolve();
  return (fn: (value: T) => T | Promise<T>): Promise<void> => {
    const op = last.then(async () => {
      const value = await get();
      const next = await fn(value);
      if (next !== value) await set(next);
    });
    last = op.catch(() => {});
    return op;
  };
}

export function takeDue(queue: QueuedPage[], now: number): QueuedPage[] {
  return queue.filter((q) => q.due <= now).slice(0, OBSERVE_MAX_THREADS);
}

export function settle(queue: QueuedPage[], sent: QueuedPage[], ok: boolean, now: number): QueuedPage[] {
  const sentViewed = new Map(sent.map((q) => [q.key, q.viewed]));
  const isSent = (q: QueuedPage) => q.viewed <= (sentViewed.get(q.key) ?? -1); // a newer view queued meanwhile stays
  if (ok) return queue.filter((q) => !isSent(q));
  return queue.map((q) => (isSent(q) ? { ...q, due: now + RETRY_MS } : q));
}
