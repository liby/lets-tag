import { describe, expect, it } from "vitest";
import type { ThreadObservation } from "@lets-tag/shared";
import { DELAY_MS, enqueue, RETRY_MS, serialUpdates, settle, takeDue, type QueuedPage } from "./queue.ts";

const obs = (page: number, subject = "s"): ThreadObservation => ({
  tid: 1, fid: 479, subject, op_excerpt: "", op_uid: null, page, pages_total: 3, replies: [], hot: [],
});

describe("upload queue", () => {
  it("delays each new page within DELAY_MS", () => {
    const [a] = enqueue([], obs(1), 0, () => 0);
    const [b] = enqueue([], obs(1), 0, () => 0.999);
    expect(a!.due).toBe(DELAY_MS[0]);
    expect(b!.due).toBeLessThan(DELAY_MS[1]);
  });

  it("restarts the delay when the same page is seen again", () => {
    const q1 = enqueue([], obs(1, "old"), 0, () => 0);
    const q2 = enqueue(q1, obs(1, "new"), 4 * 60_000, () => 0);
    expect(q2).toHaveLength(1);
    expect(q2[0]!.due).toBe(4 * 60_000 + DELAY_MS[0]);
    expect(q2[0]!.obs.subject).toBe("new");
  });

  it("removes sent pages on success but keeps a newer view queued meanwhile", () => {
    const q = enqueue(enqueue([], obs(1), 0, () => 0), obs(2), 0, () => 0);
    const sent = takeDue(q, DELAY_MS[0]);
    const meanwhile = enqueue(q, obs(2), 1, () => 0);
    const left = settle(meanwhile, sent, true, DELAY_MS[0]);
    expect(left.map((x) => x.key)).toEqual(["1:2"]);
  });

  it("retries failed pages later instead of dropping them", () => {
    const q = enqueue([], obs(1), 0, () => 0);
    const left = settle(q, takeDue(q, DELAY_MS[0]), false, DELAY_MS[0]);
    expect(left[0]!.due).toBe(DELAY_MS[0] + RETRY_MS);
  });

  it("keeps both pages when two tabs queue at once", async () => {
    let stored: QueuedPage[] = [];
    const tick = () => new Promise((r) => setTimeout(r, 1));
    const update = serialUpdates(
      async () => (await tick(), stored),
      async (q) => void (await tick(), (stored = q)),
    );
    await Promise.all([update((q) => enqueue(q, obs(1), 0)), update((q) => enqueue(q, obs(2), 0))]);
    expect(stored.map((q) => q.key).sort()).toEqual(["1:1", "1:2"]);
  });

  it("writes nothing for an update that keeps the stored value", async () => {
    let writes = 0;
    const update = serialUpdates(
      async () => [] as QueuedPage[],
      async () => void writes++,
    );
    await update((q) => q);
    await update((q) => enqueue(q, obs(1), 0));
    expect(writes).toBe(1);
  });
});
