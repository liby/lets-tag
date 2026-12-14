import { afterEach, expect, it, vi } from "vitest";
import { fakeBrowser } from "wxt/testing/fake-browser";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
  const { lookupUsers } = await import("./messages.ts");

  const known = { 1: { card, former: [] }, 2: { card: null, former: ["B", "A"] }, 3: { card: null, former: [] } };
  const first = await lookupUsers([1, 2, 3]);
  expect(await first.pending).toEqual(known);
  vi.advanceTimersByTime(10 * 60_000 - 1);
  const cached = await lookupUsers([1, 2, 3]);
  expect(cached.users).toEqual(known);
  const mixed = await lookupUsers([1, 2, 3, 4]);
  expect(mixed.users).toEqual(known);
  expect(await mixed.pending).toEqual({});
  const next = await lookupUsers([4]);
  expect(await next.pending).toEqual({ 4: { card: null, former: [] } });
  vi.advanceTimersByTime(1);
  const expired = await lookupUsers([1, 2, 3, 4]);
  await expired.pending;
  expect(request.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).uids)).toEqual([[1, 2, 3], [4], [4], [1, 2, 3]]);
});

it.each(["rejected", "null"])("keeps cached users on a %s lookup message", async (failure) => {
  vi.stubGlobal("chrome", fakeBrowser);
  const { lookupUsers } = await import("./messages.ts");
  const cached = { 1: { card: null, former: [] } };
  vi.spyOn(fakeBrowser.runtime, "sendMessage")
    .mockImplementationOnce(async () => cached)
    .mockImplementationOnce(async () => {
      if (failure === "rejected") throw new Error("channel closed");
      return null;
    });
  const { users, pending } = await lookupUsers([1, 2]);
  expect(users).toEqual(cached);
  expect(await pending).toEqual({});
});
