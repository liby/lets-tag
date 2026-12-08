import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type BrowserContext, type Worker } from "@playwright/test";

// Each `--mode` builds into its own directory: the manually installed `.output/chrome-mv3` keeps closed shadow roots, and a
// seed run keeps its server address while e2e tests rebuild theirs.
const extDir = (mode: string) => resolve(import.meta.dirname, `../.output/chrome-mv3-${mode}`);

// Only referenced inside sw.evaluate(), which runs in the extension service worker; `updateQueue` is background.ts's.
declare const chrome: { storage: { local: { get(key: string): Promise<Record<string, any>>; set(items: Record<string, unknown>): Promise<void> } } };
declare const updateQueue: <T>(fn: (queue: T[]) => T[]) => Promise<void>;

/** A saved NGA thread page (raw GBK HTML as served to a logged-in reader). It holds real posts, so it is never committed. */
export function loadFixture(path: string) {
  const html = readFileSync(path);
  const text = new TextDecoder("gb18030").decode(html);
  const tid = Number(text.match(/__CURRENT_TID\s*=\s*(\d+)/)?.[1] ?? text.match(/read\.php\?tid=(\d+)/)?.[1]);
  // commonui.postArg.proc( i, …, pid, type, null, 'uid', postTime, …
  const floors = [...text.matchAll(/commonui\.postArg\.proc\(\s*(\d+),[^;]*?,(\d+),\d+,\s*null,'(-?\d+)',(\d+)/g)]
    .map((m) => ({ i: Number(m[1]), pid: Number(m[2]), uid: Number(m[3]) }))
    .filter((f) => f.uid > 0 && f.i > 0);
  // NGA's 热点回复 on a first page, in its order.
  const hot = [...new Set([...text.matchAll(/id=['"]postcommentcontentandsubject__(\d+)/g)].map((m) => Number(m[1])))];
  return { html, tid, floors, hot, url: `https://ngabbs.com/read.php?tid=${tid}` };
}

export function buildExtension(apiBase: string, mode = "e2e"): void {
  execFileSync("pnpm", ["exec", "wxt", "build", "--mode", mode], { cwd: resolve(import.meta.dirname, ".."), env: { ...process.env, WXT_API_BASE: apiBase }, stdio: "inherit" });
}

export interface Session {
  context: BrowserContext;
  sw: Worker;
  close(): Promise<void>;
}

/**
 * A browser with the built extension, in a fresh profile (one install) unless `keep` names a profile directory to
 * reuse, which keeps the install and its upload queue across runs. With a fixture, its page is served instead of NGA's.
 */
export async function launch(fixture?: ReturnType<typeof loadFixture>, mode = "e2e", keep?: string): Promise<Session> {
  const ext = extDir(mode);
  const profile = keep ?? mkdtempSync(join(tmpdir(), "lets-tag-profile-"));
  const context = await chromium.launchPersistentContext(profile, {
    channel: "chromium",
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  });
  if (fixture) {
    await context.route(`${fixture.url}*`, (route) =>
      route.fulfill({ status: 200, headers: { "content-type": "text/html; charset=GBK" }, body: fixture.html }),
    );
  }
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  return {
    context,
    sw,
    close: async () => {
      await context.close();
      if (!keep) rmSync(profile, { recursive: true, force: true });
    },
  };
}

/** Agrees to contribute on the welcome page, as a reader must before anything is uploaded. */
export async function agreeToContribute(s: Session): Promise<void> {
  const page = await s.context.newPage();
  await page.goto(new URL("/welcome.html", s.sw.url()).href);
  await page.getByRole("button", { name: "同意，开始贡献" }).click();
  await page.getByText("已开启数据贡献").waitFor();
  await page.close();
}

export const storageGet = (sw: Worker, key: string): Promise<any> => sw.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
export const storageSet = (sw: Worker, key: string, value: unknown): Promise<void> =>
  sw.evaluate(async ([k, v]) => chrome.storage.local.set({ [k as string]: v }), [key, value] as const);
/** Writes `values` to `key` in order, all issued before any change event is handled. */
export const storageSetInTurn = (sw: Worker, key: string, values: unknown[]): Promise<void> =>
  sw.evaluate(async ([k, vs]) => void (await Promise.all((vs as unknown[]).map((v) => chrome.storage.local.set({ [k as string]: v })))), [key, values] as const);

/** Takes the replies posted before `since` (unix seconds) out of one queued view; the rest of the view stays. */
export const dropQueuedRepliesBefore = (sw: Worker, key: string, viewed: number, since: number): Promise<void> =>
  sw.evaluate(
    async ([key, viewed, since]) => {
      type View = { key: string; viewed: number; obs: { replies: { postdate: number }[] } };
      const keep = (q: View) => (q.key === key && q.viewed === viewed ? { ...q, obs: { ...q.obs, replies: q.obs.replies.filter((r) => r.postdate >= since) } } : q);
      await updateQueue<View>((queue) => queue.map(keep));
    },
    [key, viewed, since] as const,
  );

/** Makes every queued upload due now; the 1-minute flush alarm then sends it. */
export const makeQueueDue = (sw: Worker): Promise<void> =>
  sw.evaluate(async () => updateQueue<{ due: number }>((queue) => queue.map((q) => ({ ...q, due: 0 }))));
