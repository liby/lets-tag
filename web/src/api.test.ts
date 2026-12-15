import { beforeEach, expect, it, vi } from "vitest";
import { proofOfWork, turnstile } from "./proof.ts";

vi.mock("./proof.ts", () => ({ turnstile: vi.fn(), proofOfWork: vi.fn() }));
const fetchMock = vi.fn<typeof fetch>();
const issued = (token: string) => Response.json({ token, expires_at: Math.floor(Date.now() / 1000) + 60 });
const table = { table: { version: "sample", rule_ver: "winter", generated_at: 100 }, collect: true, users: {} };

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  localStorage.clear();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(turnstile).mockResolvedValue("ticket");
});

it.each([
  ["unavailable", ["turnstile_unavailable"], 1],
  ["rejected twice", ["turnstile_failed", "turnstile_failed"], 2],
  ["blocked script", [], 1],
] as const)("uses a worker proof when Turnstile is %s", async (_, errors, attempts) => {
  if (!errors.length) vi.mocked(turnstile).mockRejectedValue(new Error("Turnstile unavailable"));
  for (const error of errors) fetchMock.mockResolvedValueOnce(Response.json({ error }, { status: 400 }));
  const challenge = { challenge: "sample", difficulty: 3 };
  vi.mocked(proofOfWork).mockResolvedValue("answer");
  fetchMock.mockResolvedValueOnce(Response.json(challenge)).mockResolvedValueOnce(issued("reader"));
  const { readToken } = await import("./api.ts");
  expect(await readToken()).toBe("reader");
  expect(turnstile).toHaveBeenCalledTimes(attempts);
  expect(proofOfWork).toHaveBeenCalledWith(challenge);
  expect(fetchMock.mock.calls.at(-1)?.[1]?.body).toBe(JSON.stringify({ challenge: "sample", nonce: "answer" }));
});

it("retries a rejected Turnstile ticket with a fresh ticket, then reuses the reader until expiry", async () => {
  vi.mocked(turnstile).mockResolvedValueOnce("old").mockResolvedValueOnce("new");
  fetchMock.mockResolvedValueOnce(Response.json({ error: "turnstile_failed" }, { status: 400 }))
    .mockResolvedValueOnce(issued("reader"));
  const { readToken } = await import("./api.ts");
  await readToken();
  expect(fetchMock.mock.calls[1]?.[1]?.body).toBe(JSON.stringify({ turnstile: "new" }));
  vi.resetModules();
  const reloaded = await import("./api.ts");
  expect(await reloaded.readToken()).toBe("reader");
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
  fetchMock.mockResolvedValueOnce(issued("refreshed"));
  expect(await reloaded.readToken()).toBe("refreshed");
  now.mockRestore();
});

it("shares a refresh across concurrent 401s and only retries each request once", async () => {
  const { lookup, words } = await import("./api.ts");
  let issuedCount = 0;
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/read-token")) return issued(String(++issuedCount));
    if (new Headers(init?.headers).get("Authorization") === "Bearer 2" && String(url).endsWith("/lookup")) {
      return Response.json(table);
    }
    return Response.json({ error: "unauthorized" }, { status: 401 });
  });
  const results = await Promise.allSettled([lookup(81000000001), words(81000000001)]);
  expect(results).toMatchObject([
    { status: "fulfilled" },
    { status: "rejected", reason: { name: "ApiError", path: "users/words", status: 401 } },
  ]);
  expect(issuedCount).toBe(2);
  expect(fetchMock).toHaveBeenCalledTimes(6);
});

it("surfaces a rate limit without retrying or interpreting it as a missing person", async () => {
  const { byName } = await import("./api.ts");
  fetchMock.mockResolvedValueOnce(issued("reader"))
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "Retry-After": "42" } }));
  await expect(byName("纸鸢七号")).rejects.toMatchObject({ name: "RateLimit", seconds: 42 });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
