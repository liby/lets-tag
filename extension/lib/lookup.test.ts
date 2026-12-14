import { afterEach, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("caches cards and known absences for ten minutes but retries unknown users on the next page", async () => {
  vi.stubGlobal("chrome", fakeBrowser);
  vi.useFakeTimers({ toFake: ["Date"] });
  const card = { labels: [], style: null, declared: [], activity: { replies: 3 } };
  const table = { version: "v1", rule_ver: "S16.1", generated_at: 1 };
  const users = {
    1: { card, names: null },
    2: { card: null, names: { current: "C", former: ["B", "A"], seen_at: 1 } },
  };
  const request = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ table, collect: true, users }))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "3600" } }))
    .mockImplementation(async () => Response.json({ table, collect: true, users: {} }));
  vi.stubGlobal("fetch", request);
  await fakeBrowser.storage.local.set({ readToken: "test" });
  const { default: background } = await import("../entrypoints/background.ts");
  background.main();
  const lookup = (...uids: number[]) => fakeBrowser.runtime.sendMessage({ type: "lookup", uids });

  const known = { 1: { card, former: [] }, 2: { card: null, former: ["B", "A"] }, 3: { card: null, former: [] } };
  expect(await lookup(1, 2, 3)).toEqual(known);
  vi.advanceTimersByTime(10 * 60_000 - 1);
  await lookup(1, 2, 3);
  expect(await lookup(1, 2, 3, 4)).toEqual(known);
  expect(await lookup(4)).toEqual({ 4: { card: null, former: [] } });
  vi.advanceTimersByTime(1);
  await lookup(1, 2, 3, 4);
  expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).uids)).toEqual([[1, 2, 3], [4], [4], [1, 2, 3]]);
});
