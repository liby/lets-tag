import { expect, test } from "@playwright/test";
import { BOARDS, ObserveRequest, type UsersResponse, type ThreadHot, type UserCard } from "@lets-tag/shared";
import { agreeToContribute, buildExtension, launch, loadFixture, makeQueueDue, storageGet, storageSet, storageSetInTurn, type Session } from "./launch.ts";
import { startMockApi, type MockApi } from "./mock-api.ts";

const FIXTURE = process.env.LETS_TAG_FIXTURE;
test.skip(!FIXTURE, "set LETS_TAG_FIXTURE to a saved NGA read.php page");

const fixture = FIXTURE ? loadFixture(FIXTURE) : null!;
const { tid, floors, hot: hotPids } = fixture ?? { tid: 0, floors: [], hot: [] };
const [a, b, c] = [...new Map(floors.map((f) => [f.uid, f])).values()];

const user = (patch: Partial<UserCard>): UsersResponse["users"][string] => ({
  card: { labels: [], style: null, declared: [], activity: { replies: 30 }, ...patch },
  names: null,
});
const lookup = (): UsersResponse => ({
  table: { version: "v1", rule_ver: "S16", generated_at: Math.floor(Date.now() / 1000) - 3600 },
  collect: true,
  users: {
    [a!.uid]: user({
      labels: [
        { name: "BLG", dir: 1, tier: 2, n: 23, evidence: [a!.pid] },
        { name: "TES", dir: -1, tier: 2, n: 30, evidence: [a!.pid] },
        { name: "JDG", dir: -1, tier: 2, n: 8, evidence: [] },
      ],
      declared: [a!.pid],
    }),
    [b!.uid]: user({ labels: [{ name: "WBG", dir: 1, tier: 1, n: 3, evidence: [] }], activity: { replies: 3 } }),
    [c!.uid]: user({ labels: [{ name: "WBG", dir: 1, tier: 2, n: 12, evidence: [] }] }),
  },
});
const hot = (): ThreadHot => ({
  tid, title_has_claim: true,
  hot: [
    { pid: hotPids[0]!, seen: true, toward_op: "disagree", side: { name: "Wei", dir: 1 }, image_only: false, classified: true },
    { pid: hotPids[1]!, seen: true, toward_op: null, side: null, image_only: false, classified: true },
    { pid: hotPids[2]!, seen: false, toward_op: null, side: null, image_only: false, classified: false },
  ],
});

let api: MockApi;
let session: Session;

test.beforeAll(async () => {
  expect(floors.length, "fixture floors parsed").toBeGreaterThan(5);
  expect(hotPids.length, "fixture is a first page with NGA hot replies").toBeGreaterThan(2);
  api = await startMockApi(lookup(), hot());
  buildExtension(api.url);
  session = await launch(fixture);
  const welcome = await session.context.newPage();
  await welcome.goto(new URL("/welcome.html", session.sw.url()).href);
  await welcome.getByRole("button", { name: "暂不上传" }).click();
  await expect(welcome.getByText("未开启上传")).toBeVisible();
  expect((await storageGet(session.sw, "settings"))?.upload ?? false).toBe(false);
  await welcome.close();
  await agreeToContribute(session);
  await expect.poll(async () => storageGet(session.sw, "readToken")).toBe("t-read");
});

test.afterAll(async () => {
  await session?.close();
  await api?.close();
});

test("tags, card, thread bar and delayed upload on a real thread page", async () => {
  const page = await session.context.newPage();
  await page.goto(fixture.url);

  const order = ["TES 黑", "BLG 粉", "JDG 黑"];
  await expect(page.locator(`#posterinfo${a!.i} .tag`)).toHaveText(order);
  await expect(page.locator(`#posterinfo${a!.i} .more`)).toHaveCount(0);
  await expect(page.locator(`#posterinfo${b!.i} .tag.mid`)).toHaveText(["WBG 粉?"]);
  await expect(page.locator(`#posterinfo${c!.i} .tag`)).toHaveText(["WBG 粉"]);

  // Card on hover: one card per page, shown and hidden in place.
  const cardBox = page.locator(".card");
  await page.locator(`#postauthor${b!.i}`).hover();
  await expect(cardBox).toBeVisible();
  await expect(cardBox).toContainText("WBG 粉 疑似，证据");
  await page.mouse.move(0, 0);
  await expect(cardBox).toBeHidden();
  await page.locator(`#postauthor${a!.i}`).hover();
  await expect(cardBox).toBeVisible();
  await expect(cardBox.locator(".grid b")).toHaveText(order);
  await expect(cardBox.getByText("发言 1", { exact: true }).getByRole("link", { name: "1" })).toHaveAttribute("href", `/read.php?pid=${a!.pid}`);
  await expect(cardBox).toContainText("BLG 粉 实锤，证据 1");

  const note = cardBox.getByRole("textbox", { name: "小本本" });
  const height = await note.evaluate((el) => el.clientHeight);
  const text = "老熟人\n比赛日必到\n擅长复盘";
  await note.fill(text);
  await note.blur();
  await expect(page.locator(`#posterinfo${a!.i}`)).not.toContainText("老熟人");
  await expect(page.locator(`#posterinfo${a!.i} .tag`)).toHaveText(order);
  await page.mouse.move(0, 0);
  await expect(cardBox).toBeHidden();
  await page.locator(`#postauthor${a!.i}`).hover();
  await expect(note).toHaveValue(text);
  expect(await note.evaluate((el) => el.clientHeight)).toBe(height);
  await note.fill("");
  await note.blur();
  await expect.poll(async () => (await storageGet(session.sw, "notes"))?.[a!.uid]).toBeUndefined();
  await page.mouse.move(0, 0);
  await expect(cardBox).toBeHidden();

  // Hiding closes the open card; restoring shows the labels again in the open card.
  await page.locator(`#postauthor${b!.i}`).hover();
  await cardBox.getByRole("button", { name: "不看 TA 的成分" }).click();
  await expect(cardBox).toBeHidden();
  await expect(page.locator(`#posterinfo${b!.i} .tag`)).toHaveCount(0);
  await page.mouse.move(0, 0);
  await page.locator(`#postauthor${b!.i}`).hover();
  await expect(cardBox).toContainText("TA 的成分已隐藏");
  await cardBox.getByRole("button", { name: "恢复显示" }).click();
  await expect(cardBox).toContainText("WBG 粉 疑似，证据");
  await expect(page.locator(`#posterinfo${b!.i} .tag`)).toHaveText(["WBG 粉?"]);
  await page.mouse.move(0, 0);

  // Thread bar: three identified people are too few to count. NGA's hot replies are asked about only on click, without
  // the token, and each gets its line inside NGA's own bubble.
  const bar = page.locator(".bar");
  await expect(bar).toContainText("查出成分的不到 10 人，暂不统计");
  expect(api.threadAuthorizations).toEqual([]);
  const heading = page.locator("#hightlight_for_0 > h4");
  await heading.getByRole("button", { name: "查看风向" }).click();
  const hotLine = (pid: number) => page.locator(`#postcommentcontentandsubject__${pid} .hotline`);
  await expect(hotLine(hotPids[0]!)).toHaveText("风向：反驳楼主，向着 Wei");
  await expect(hotLine(hotPids[1]!)).toHaveText("风向：申请中译中");
  await expect(hotLine(hotPids[0]!)).toHaveCount(1);
  await expect(hotLine(hotPids[2]!)).toHaveCount(0);
  expect(api.threadAuthorizations).toEqual([undefined]);
  await heading.getByRole("button", { name: "收起风向" }).click();
  await expect(hotLine(hotPids[0]!)).toHaveCount(0);

  // The page view waits in the upload queue; quoted text stays out of the author's own words.
  const queue = (await storageGet(session.sw, "queue")) as { due: number; obs: any }[];
  expect(queue).toHaveLength(1);
  const replies = queue[0]!.obs.replies as { own_text: string; quoted: { text: string; pid: number | null } | null; pid: number }[];
  expect(replies.length).toBeGreaterThan(5);
  expect(replies.every((r) => r.pid > 0)).toBe(true);
  // A first page carries its opening post as an excerpt, with its author for an opt-out to find.
  expect(queue[0]!.obs.op_excerpt.length).toBeGreaterThan(0);
  expect(queue[0]!.obs.op_uid).toBeGreaterThan(0);
  // NGA's hot reply boxes go up with the page, as their own words without NGA's 「…… [原帖]」 link.
  const boxes = queue[0]!.obs.hot as { pid: number; text: string }[];
  expect(boxes.map((h) => h.pid)).toEqual(hotPids);
  expect(boxes.every((h) => h.text.length > 0 && !h.text.includes("[原帖]"))).toBe(true);
  // A quote can also contain outside text with no link to a floor.
  const withQuote = replies.find((r) => r.quoted?.pid && r.quoted.text.length > 10);
  expect(withQuote, "a floor quoting another floor").toBeDefined();
  expect(withQuote!.own_text).not.toContain(withQuote!.quoted!.text.slice(0, 10));
  expect(withQuote!.quoted!.text).not.toMatch(/^(Reply|Post by|by\b)/); // the quote header (link, author, date) is stripped
  expect(queue[0]!.due).toBeGreaterThan(Date.now() + 4 * 60_000);

  // Make it due; the 1-minute flush alarm uploads it with an install token.
  await makeQueueDue(session.sw);
  await expect.poll(() => api.observed.length, { timeout: 90_000 }).toBe(1);
  expect(ObserveRequest.safeParse(api.observed[0]!.body).success).toBe(true);
  expect(api.observed[0]!.authorization).toBe("Bearer t-test");

  // A page queued before uploading is switched off is dropped, not sent, even when it is switched back on at once.
  const settings = (upload: boolean, boards = [...BOARDS.keys()]) => ({ boards, display: "show", showMid: false, showStyle: false, showBar: true, upload });
  const queued = async () => ((await storageGet(session.sw, "queue")) ?? []).length;
  await page.reload();
  await expect.poll(queued).toBe(1);
  await storageSetInTurn(session.sw, "settings", [settings(false), settings(true)]);
  await expect.poll(queued).toBe(0);
  expect(api.observed).toHaveLength(1);

  // Also when it is switched off while the upload waits for a new install token, even if it is back on by the time the
  // token arrives.
  await storageSet(session.sw, "token", null);
  await page.reload();
  await expect.poll(queued).toBe(1);
  const release = api.holdChallenge();
  const asked = api.challenges();
  await makeQueueDue(session.sw);
  await expect.poll(() => api.challenges(), { timeout: 90_000 }).toBe(asked + 1);
  await storageSet(session.sw, "settings", settings(false));
  await expect.poll(queued).toBe(0);
  await storageSet(session.sw, "settings", settings(true));
  release();
  await expect.poll(async () => Boolean(await storageGet(session.sw, "token"))).toBe(true);
  await page.waitForTimeout(2000); // the send would follow the token right away
  expect(api.observed).toHaveLength(1);
  expect(await queued()).toBe(0);

  // Switching the page's board off drops its queued view and takes the extension off the open page; on again, the page
  // shows it again without a reload.
  await storageSet(session.sw, "settings", settings(true));
  await page.reload();
  await expect.poll(queued).toBe(1);
  await expect(page.locator(".bar")).toHaveCount(1);
  const toggle = page.getByRole("button", { name: "查看风向" });
  await storageSet(session.sw, "settings", { ...settings(true), showBar: false });
  await expect(toggle).toBeHidden();
  await storageSet(session.sw, "settings", settings(true));
  await expect(toggle).toBeVisible();
  await storageSet(session.sw, "settings", settings(true, []));
  await expect.poll(queued).toBe(0);
  await expect(page.locator("[data-lets-tag]")).toHaveCount(0);
  await storageSet(session.sw, "settings", settings(false));
  await expect(page.locator(".bar")).toHaveCount(1);
  await expect(page.locator(`#posterinfo${c!.i} .tag`)).toHaveText(["WBG 粉"]);
});

test("tags a page NGA swaps in place, once, keeping its hot replies open", async () => {
  const page = await session.context.newPage();
  await page.goto(fixture.url);
  const tags = page.locator(`#posterinfo${c!.i} .tag`);
  await expect(tags).toHaveText(["WBG 粉"]);
  await page.getByRole("button", { name: "查看风向" }).click();
  const hotLine = page.locator(`#postcommentcontentandsubject__${hotPids[0]} .hotline`);
  await expect(hotLine).toHaveText("风向：反驳楼主，向着 Wei");
  // NGA opens threads and their pages by replacing `#m_posts`; a copy without our hosts stands in for the new page.
  await page.evaluate(() => {
    const old = document.getElementById("m_posts")!;
    const next = old.cloneNode(true) as HTMLElement;
    next.querySelectorAll("[data-lets-tag]").forEach((e) => e.remove());
    old.replaceWith(next);
  });
  await expect(tags).toHaveText(["WBG 粉"]);
  await expect(page.locator(`#posterinfo${c!.i} [data-row]`)).toHaveCount(1);
  await expect(page.locator(".bar")).toHaveCount(1);
  await expect(hotLine).toHaveText("风向：反驳楼主，向着 Wei");
});

test("saving one setting keeps another that a different page changed meanwhile", async () => {
  const options = await session.context.newPage();
  await options.goto(new URL("/options.html", session.sw.url()).href);
  const showMid = options.getByLabel("显示带问号的疑似标签");
  await expect(showMid).toBeVisible();
  await storageSet(session.sw, "settings", { boards: [...BOARDS.keys()], display: "show", showMid: true, showStyle: false, showBar: true, upload: true });
  await expect(options.getByLabel(/上传我看到的帖子和回复/)).toBeChecked();
  // Another page switches uploading off; before this page redraws, the reader unticks a different box here.
  await options.evaluate(async () => {
    const c = (globalThis as any).chrome;
    await c.storage.local.set({ settings: { ...(await c.storage.local.get("settings")).settings, upload: false } });
    [...document.querySelectorAll("label")].find((l) => l.textContent?.includes("显示带问号的疑似标签"))!.querySelector("input")!.click();
  });
  await expect.poll(async () => (await storageGet(session.sw, "settings"))?.showMid).toBe(false);
  expect((await storageGet(session.sw, "settings")).upload).toBe(false);
  await options.close();
});
