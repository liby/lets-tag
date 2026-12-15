import { beforeEach, expect, it, vi } from "vitest";
import html from "../dist/index.html?raw";
import { ngaName, ngaUid } from "./nga.ts";
import { turnstile } from "./proof.ts";

vi.mock("./nga.ts", () => ({ ngaUid: vi.fn(), ngaName: vi.fn() }));
vi.mock("./proof.ts", () => ({ turnstile: vi.fn(async () => "ticket") }));
const fetchMock = vi.fn<typeof fetch>();
const fetchWords = vi.fn<typeof fetch>();
const loadFont = vi.fn(async function (this: FontFace) { return this; });
const table = { version: "sample", rule_ver: "winter", generated_at: 100 };
const person = { card: null, names: { current: "纸鸢七号", former: ["晴天饼干"], seen_at: 80 } };
const holder = { ...person, names: { ...person.names, current: "晴天饼干", former: [] } };
const withPosts = { ...person, card: { labels: [], declared: [82000000001], activity: { replies: 2 }, style: null } };
const unnamed = { ...withPosts, names: null };
let result: HTMLElement;
let input: HTMLInputElement;

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    measureText: (_text: string) => ({
      fontBoundingBoxAscent: 106, fontBoundingBoxDescent: 34,
      actualBoundingBoxAscent: 79, actualBoundingBoxDescent: 10,
    }),
  } as CanvasRenderingContext2D);
  vi.stubGlobal("FontFace", class { load = loadFont; });
  Object.assign(document, { fonts: new Set() });
  localStorage.clear();
  fetchWords.mockImplementation(async () => Response.json({ replies: 0, words: [], posts: [] }));
  vi.stubGlobal("fetch", (url: string, init: RequestInit) =>
    url.endsWith("/words") ? fetchWords(url, init) : fetchMock(url, init));
  const template = document.createElement("template");
  template.innerHTML = html;
  document.body.replaceChildren(template.content.querySelector("main")!);
  result = document.querySelector("#result")!;
  input = document.querySelector("input")!;
  history.replaceState(null, "", "/lets-tag/");
  fetchMock.mockResolvedValueOnce(Response.json({ token: "sample", expires_at: 4000000000 }));
});

function submit(text: string) {
  input.value = text;
  input.form!.requestSubmit();
}

function paste(text: string) {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  const event = new ClipboardEvent("paste", { clipboardData, cancelable: true });
  input.dispatchEvent(event);
  return event;
}

function users(records: object = {}) {
  return Response.json({ table, collect: true, users: records });
}

it("keeps a late loading timer from replacing a quick result or a newer input error", async ({ onTestFinished }) => {
  await import("./main.ts");
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  fetchMock.mockImplementation(async () => users());
  submit("81000000001");
  await vi.advanceTimersByTimeAsync(300);
  expect(result.textContent).toContain("查无此人");
  expect(result.querySelector("[role=tablist]")).toBeNull();
  fetchMock.mockImplementation(() => new Promise(() => {}));
  submit("81000000002");
  submit("UID: -88");
  await vi.advanceTimersByTimeAsync(300);
  expect(result.textContent).toContain("请输入");
});

it.for([
  ["81000000001", "查无此人", () => users()],
  ["晴天饼干", "要查哪位", () => users({ 81000000001: person, 81000000002: person })],
  ["晴天饼干", "重试", () => new Response(null, { status: 503 })],
] as const)("keeps the wait visible for 700 ms before showing %s → %s", async ([text, expected, reply], { onTestFinished }) => {
  vi.mocked(ngaUid).mockResolvedValue(undefined);
  await import("./main.ts");
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  fetchMock.mockImplementation(async () => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    return reply();
  });
  submit(text);
  await vi.advanceTimersByTimeAsync(200);
  expect(result.textContent).toContain("正在查成分");
  await vi.advanceTimersByTimeAsync(699);
  expect(result.textContent).toContain("正在查成分");
  await vi.advanceTimersByTimeAsync(1);
  expect(result.textContent).toContain(expected);
});

it("announces one wait across token issuance, nickname resolution and lookup", async ({ onTestFinished }) => {
  vi.mocked(ngaUid).mockResolvedValue(undefined);
  fetchMock.mockReset().mockImplementation(async (url) => {
    if (String(url).endsWith("/read-token")) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      return Response.json({ token: "sample", expires_at: 4000000000 });
    }
    if (String(url).endsWith("/by-name")) return users({ 81000000001: person });
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return users({ 81000000001: person });
  });
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  await import("./main.ts");
  submit("晴天饼干");
  await vi.advanceTimersByTimeAsync(150);
  expect(result.textContent).toBe("");
  await vi.advanceTimersByTimeAsync(100);
  const announcement = result.querySelector(".announcement");
  expect(announcement?.textContent).toBe("正在查成分…");
  expect(result.querySelector('[aria-hidden="true"]')?.textContent).toContain("让子弹飞一会儿");
  await vi.advanceTimersByTimeAsync(1000);
  expect(result.querySelector(".announcement")).toBe(announcement);
  await vi.advanceTimersByTimeAsync(1250);
  expect(result.querySelector("h2")?.textContent).toBe("纸鸢七号");
});

it("opens a UID link and restores it after an unverified paste without leaking the nickname to the URL", async () => {
  history.replaceState(null, "", "/lets-tag/?uid=81000000001");
  fetchMock.mockImplementation(async () => users());
  await import("./main.ts");
  await vi.waitFor(() => expect(result.textContent).toContain("81000000001"));
  input.select();
  paste("昵称：纸鸢七号\nUID: 81000000002");
  expect(location.search).toBe("?uid=81000000001");
  input.form!.requestSubmit();
  expect(location.search).toBe("?uid=81000000002");
  await vi.waitFor(() => expect(result.textContent).toContain("纸鸢七号昵称未核验"));
  expect(ngaName).not.toHaveBeenCalled();
  const back = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
  history.back();
  await back;
  await vi.waitFor(() => expect(result.textContent).toContain("81000000001"));
  expect(result.textContent).not.toContain("纸鸢七号");
});

it("does not send invalid UIDs, thread links or pasted blocks as nicknames", async () => {
  await import("./main.ts");
  paste("81000\n000001");
  input.form!.requestSubmit();
  input.value = "一段旧文字";
  input.setSelectionRange(2, 3);
  expect(paste("文字\n另一段").defaultPrevented).toBe(true);
  expect(input.value).toBe("一段文字\t另一段文字");
  input.form!.requestSubmit();
  submit("https://ngabbs.com/read.php?tid=82000000001");
  submit("ngabbs.com/read.php?pid=82000000001");
  submit("9007199254740992");
  submit("UID: -88");
  submit("1e3");
  submit("风".repeat(41));
  expect(ngaUid).not.toHaveBeenCalled();
  expect(location.search).toBe("");
});

it("waits for submit before verifying and uses the edited nickname confirmed only by NGA", async () => {
  vi.mocked(ngaUid).mockResolvedValue(81000000007);
  fetchMock.mockResolvedValueOnce(users()).mockResolvedValueOnce(users({ 81000000007: unnamed }));
  await import("./main.ts");
  expect(paste("晴天饼干").defaultPrevented).toBe(false);
  expect(turnstile).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
  expect(ngaUid).not.toHaveBeenCalled();

  submit("  浅海邮局  ");
  await vi.waitFor(() => expect(result.querySelector("h2")?.textContent).toBe("浅海邮局"));
  expect(ngaUid).toHaveBeenCalledWith("浅海邮局");
  expect(ngaName).not.toHaveBeenCalled();
  expect(location.search).toBe("?uid=81000000007");
});

it("offers even a single server match for selection when NGA cannot confirm the name", async () => {
  vi.mocked(ngaUid).mockRejectedValue(new Error("NGA unavailable"));
  fetchMock.mockImplementation(async () => users({ 81000000001: person }));
  await import("./main.ts");
  submit("晴天饼干");
  await vi.waitFor(() => expect(result.querySelector("button")?.textContent).toContain("纸鸢七号"));
  expect(result.textContent).toContain("暂时没法确认谁在 NGA 用这个昵称。");
  expect(location.search).toBe("");
  result.querySelector("button")!.click();
  expect(location.search).toBe("?uid=81000000001");
});

it("offers a retry when NGA fails and the server has no nickname match", async ({ onTestFinished }) => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  onTestFinished(() => { warn.mockRestore(); });
  const failure = new Error("NGA timed out");
  vi.mocked(ngaUid).mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
  fetchMock.mockImplementation(async () => users());
  await import("./main.ts");
  submit("晴天饼干");
  await vi.waitFor(() => expect(result.querySelector("button")?.textContent).toBe("重试"));
  expect(warn.mock.calls[0]?.[1]).toBe(failure);
  expect(result.textContent).not.toContain("查无此人");
  result.querySelector("button")!.click();
  await vi.waitFor(() => expect(result.textContent).toBe("查无此人"));
});

it("discards invalid recent entries and remembers the name NGA found by UID", async () => {
  localStorage.setItem("lets-tag.recent", JSON.stringify([{ uid: -1, name: "旧样例" }]));
  fetchMock.mockResolvedValueOnce(users({ 81000000007: unnamed }));
  vi.mocked(ngaName).mockResolvedValue("浅海邮局");
  await import("./main.ts");
  submit("81000000007");
  await vi.waitFor(() => expect(result.querySelector("h2")?.textContent).toBe("浅海邮局"));
  expect(ngaName).toHaveBeenCalledWith(81000000007);
  expect(JSON.parse(localStorage.getItem("lets-tag.recent")!)).toEqual([{ uid: 81000000007, name: "浅海邮局" }]);
});

it("waits for a choice before looking up a paste with two UIDs", async () => {
  fetchMock.mockImplementation(async () => users());
  await import("./main.ts");
  paste("UID: 81000000003\nUID: 81000000004");
  input.form!.requestSubmit();
  expect(turnstile).not.toHaveBeenCalled();
  expect(location.search).toBe("");
  result.querySelectorAll("button")[1]!.click();
  expect(location.search).toBe("?uid=81000000004");
});

it("opens the current holder and switches directly to the only former holder and back", async () => {
  vi.mocked(ngaUid).mockResolvedValue(81000000002);
  fetchMock.mockImplementation(async (url, init) => {
    if (String(url).endsWith("/by-name")) {
      expect(init?.body).toBe(JSON.stringify({ name: "晴天饼干" }));
      return users({ 81000000001: person, 81000000002: holder });
    }
    return init?.body === '{"uids":[81000000001]}' ? users({ 81000000001: person }) : users({ 81000000002: holder });
  });
  await import("./main.ts");
  submit("晴天饼干");
  const action = () => result.querySelector<HTMLButtonElement>(":scope > button")!;
  await vi.waitFor(() => expect(action()?.textContent).toBe("还有 1 人曾用这个昵称"));
  action().click();
  await vi.waitFor(() => expect(result.querySelector("h2")?.textContent).toBe("纸鸢七号"));
  action().click();
  expect(location.search).toBe("?uid=81000000002");
});

it("offers the other matches on demand with the NGA holder ahead of a stale current name", async () => {
  vi.mocked(ngaUid).mockResolvedValue(81000000003);
  fetchMock.mockImplementation(async (url) => String(url).endsWith("/by-name")
    ? users({ 81000000001: person, 81000000002: holder })
    : users());
  await import("./main.ts");
  submit("晴天饼干");
  await vi.waitFor(() => expect(result.querySelector("button")?.textContent).toBe("还有 2 人曾用这个昵称"));
  result.querySelector("button")!.click();
  expect([...result.querySelectorAll("button small")].map((line) => line.textContent)).toEqual([
    "现用这个昵称 · UID：81000000003 · 标签数未知",
    "曾用这个昵称 · UID：81000000001 · 0 个标签",
    "曾用这个昵称 · UID：81000000002 · 0 个标签",
  ]);
});

it("uses only a unique current name in the server index when NGA fails", async () => {
  vi.mocked(ngaUid).mockRejectedValue(new Error("NGA unavailable"));
  const holder = { ...person, names: { ...person.names, current: "Écho", former: [] } };
  const other = { ...person, names: { ...person.names, current: "écho", former: ["Écho"] } };
  fetchMock.mockImplementation(async () => users({ 81000000001: other, 81000000002: holder }));
  await import("./main.ts");
  submit("ÉCHO");
  await vi.waitFor(() => expect(result.querySelector("h2")?.textContent).toBe("Écho"));
  fetchMock.mockImplementation(async () => users({ 81000000001: holder, 81000000002: holder }));
  submit("ÉCHO");
  await vi.waitFor(() => expect(result.textContent).toContain("要查哪位"));
});

it("starts the brush font, words and lookup together and ignores late results after a new search", async () => {
  let finish!: (response: Response) => void;
  const old = new Promise<Response>((resolve) => { finish = resolve; });
  fetchMock.mockImplementation(async (_, init) =>
    init?.body === '{"uids":[81000000001]}' ? old : users({ 81000000002: withPosts }));
  await import("./main.ts");
  expect(loadFont).not.toHaveBeenCalled();
  submit("81000000001");
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(fetchWords).toHaveBeenCalledTimes(1);
  expect(loadFont).toHaveBeenCalledOnce();
  submit("81000000002");
  await vi.waitFor(() => expect(result.textContent).toContain("纸鸢七号"));
  finish(users({ 81000000001: unnamed }));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(result.textContent).toContain("81000000002");
  expect(ngaName).not.toHaveBeenCalled();
});

it("loads the brush on retry after the font and lookup both failed", async () => {
  loadFont.mockRejectedValueOnce(new Error("Offline"));
  fetchMock.mockRejectedValueOnce(new Error("Offline")).mockResolvedValueOnce(users({ 81000000001: person }));
  fetchWords.mockImplementation(async () => word("团战"));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.textContent).toContain("重试"));
  result.querySelector("button")!.click();
  await vi.waitFor(() => {
    const cloud = result.querySelector<HTMLElement>(".lt-cloud");
    expect(cloud?.style.getPropertyValue("--brush")).toContain("Ma Shan Zheng");
  });
  expect(document.fonts.size).toBe(1);
});

function word(text: string) {
  return Response.json({
    replies: 1,
    words: [{ text, kind: "game", n: 1, posts: [0] }],
    posts: [{ pid: 82000000001, tid: 83000000001, posted_at: 1797000000, excerpts: [] }],
  });
}

it("shows the card before words arrive and never puts old words on a new card", async () => {
  let finish!: (response: Response) => void;
  fetchWords.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; })).mockResolvedValueOnce(word("团战"));
  fetchMock.mockImplementation(async () => users({ 81000000001: person, 81000000002: person }));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.textContent).toContain("81000000001"));
  submit("81000000002");
  await vi.waitFor(() => expect(result.querySelector("#word-cloud .lt-key b")?.textContent).toBe("团战"));
  finish(word("打野"));
  await new Promise((resolve) => setTimeout(resolve));
  expect(result.querySelector("#word-cloud .lt-key b")?.textContent).toBe("团战");
  expect(fetchWords.mock.calls.map(([, init]) => init?.body)).toEqual(['{"uid":81000000001}', '{"uid":81000000002}']);
});

it("distinguishes tentative seals from confirmed ones even without a word cloud", async () => {
  const card = {
    labels: [
      { name: "北岸队", dir: 1, tier: 2, n: 5, evidence: [] },
      { name: "星桥队", dir: -1, tier: 1, n: 2, evidence: [] },
    ],
    declared: [], activity: { replies: 7 }, style: null,
  };
  fetchMock.mockImplementation(async () => users({ 81000000001: { ...person, card } }));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.querySelectorAll(".seal")).toHaveLength(2));
  const [confirmed, tentative] = result.querySelectorAll(".seal");
  expect(confirmed!.className).not.toBe(tentative!.className);
  expect(result.querySelector<HTMLElement>("[role=tablist]")!.hidden).toBe(true);
  expect(confirmed!.closest("[hidden]")).toBeNull();
  expect(result.querySelector("#word-cloud")).toBeNull();
});

it("shows every label at once and keeps related links on their own tab", async () => {
  const labels = Array.from("甲乙丙丁戊己", (name) => ({ name, dir: 1, tier: 2, n: 3, evidence: [] }));
  const card = { labels, declared: [], related: [82000000002], activity: { replies: 9 }, style: null };
  fetchMock.mockResolvedValueOnce(users({ 81000000001: { ...person, card } }));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.querySelector("#panel-labels")).not.toBeNull());
  expect(result.querySelector("#tab-labels")?.textContent).toBe("成分");
  const rows = [...result.querySelectorAll("#panel-labels .stamp")];
  expect(rows.filter((row) => !row.closest("[hidden]"))).toHaveLength(labels.length);
  expect(result.querySelector("#panel-labels a")).toBeNull();
  result.querySelector<HTMLButtonElement>("#tab-posts")!.click();
  expect(result.querySelector("#panel-posts:not([hidden]) a")?.getAttribute("href")).toBe("https://ngabbs.com/read.php?pid=82000000002");
});

it("hides a failed cloud but still loads words on the next search", async () => {
  fetchWords.mockResolvedValueOnce(new Response(null, { status: 404 })).mockResolvedValueOnce(word("对线"));
  fetchMock.mockImplementation(async () => users({ 81000000001: person }));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.textContent).toContain("纸鸢七号"));
  expect(result.querySelector("#word-cloud")).toBeNull();
  submit("81000000001");
  await vi.waitFor(() => expect(result.textContent).toContain("对线"));
});

it("waits for NGA to replace a pasted name and keeps the card if NGA fails", async ({ onTestFinished }) => {
  fetchMock.mockImplementation(async () => users({ 81000000007: unnamed }));
  vi.mocked(ngaName).mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    return "浅海邮局";
  }).mockRejectedValueOnce(new Error("NGA timed out"));
  await import("./main.ts");
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  submit("昵称：白云邮差 UID：81000000007");
  await vi.advanceTimersByTimeAsync(999);
  expect(result.textContent).toContain("正在查成分");
  await vi.advanceTimersByTimeAsync(1);
  expect(result.querySelector("h2")?.textContent).toBe("浅海邮局");
  submit("81000000007");
  await vi.advanceTimersByTimeAsync(0);
  expect(result.querySelector("h2")?.textContent).toBe("暂无昵称");
});

it("closes the footer's opt-out note when navigating back from a result", async () => {
  fetchMock.mockResolvedValueOnce(users({ 81000000001: withPosts }));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.querySelector("h2")).not.toBeNull());
  const question = document.querySelector<HTMLButtonElement>("footer button")!;
  question.click();
  expect(question.getAttribute("aria-expanded")).toBe("true");
  history.back();
  await vi.waitFor(() => expect(question.getAttribute("aria-expanded")).toBe("false"));
});

it("prefetches sharing after the brush loads and shows progress on a slow first press", async ({ onTestFinished }) => {
  let finishFont!: () => void;
  loadFont.mockImplementationOnce(function (this: FontFace) {
    return new Promise<FontFace>((resolve) => { finishFont = () => resolve(this); });
  });
  let fail!: () => void;
  const chunk = new Promise<never>((_, reject) => {
    fail = () => reject(new TypeError("Offline"));
  });
  const download = vi.fn(() => chunk);
  vi.doMock("./share.ts", download);
  onTestFinished(() => { vi.doUnmock("./share.ts"); });
  fetchMock.mockResolvedValueOnce(users({ 81000000001: withPosts }));
  await import("./main.ts");
  submit("81000000001");
  const open = await vi.waitUntil(() => result.querySelector<HTMLButtonElement>(".share button"));
  expect(download).not.toHaveBeenCalled();
  finishFont();
  await vi.waitFor(() => expect(download).toHaveBeenCalled());
  open.click();
  expect(open.getAttribute("aria-busy")).toBe("true");
  expect(open.textContent).toBe("稍候");
  fail();
  await vi.waitFor(() => expect(result.querySelector(".share output")?.textContent).toContain("刷新"));
  expect(download).toHaveBeenCalledOnce();
  expect(open.hasAttribute("aria-busy")).toBe(false);
  expect(open.textContent).toBe("分享");
});

it("shows the card instead of a cloud with unassigned excerpt marks", async () => {
  fetchWords.mockResolvedValueOnce(Response.json({
    replies: 1,
    words: [{ text: "团战", kind: "game", n: 1, posts: [0] }],
    posts: [{ pid: 82000000001, tid: 83000000001, posted_at: 1797000000, excerpts: [{ text: "团战", marks: [[0, 2]] }] }],
  }));
  fetchMock.mockResolvedValueOnce(users({ 81000000001: withPosts }));
  await import("./main.ts");
  submit("81000000001");
  await vi.waitFor(() => expect(result.querySelector("#panel-labels:not([hidden])")?.textContent).toContain("有迹可循"));
});

it("opens a tab link and roves focus and panels without adding history entries", async () => {
  history.replaceState(null, "", "?uid=81000000001&tab=labels");
  const length = history.length;
  fetchWords.mockResolvedValueOnce(word("团战"));
  const card = { ...withPosts.card, declared: [], style: "neutral" };
  fetchMock.mockResolvedValueOnce(users({ 81000000001: { ...person, card } }));
  await import("./main.ts");
  await vi.waitFor(() => expect(result.querySelector(".lt-key")).not.toBeNull());
  const tabs = [...result.querySelectorAll<HTMLButtonElement>("[role=tablist] [role=tab]")];
  const [cloud, labels, posts] = tabs;
  expect(tabs.map((tab) => tab.textContent)).toEqual(["词云", "成分", "人设"]);
  expect(tabs.map((tab) => tab.tabIndex)).toEqual([-1, 0, -1]);
  expect(result.querySelector("[role=tabpanel]:not([hidden])")!.textContent).toBe("初来乍到");
  expect(result.querySelector("#panel-posts")!.textContent).toBe("江湖人称端水大师");
  const trigger = result.querySelector<HTMLButtonElement>(".who button")!;
  trigger.click();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  const note = document.getElementById(trigger.getAttribute("aria-controls")!)!;
  expect(note.textContent).toBe("曾用名：晴天饼干");
  expect(note.id).not.toBe(result.querySelector(".info")!.getAttribute("aria-controls"));
  trigger.click();
  labels!.focus();
  for (const [key, tab, suffix] of [
    ["ArrowRight", posts, "&tab=posts"], ["ArrowRight", cloud, ""],
    ["ArrowLeft", posts, "&tab=posts"], ["ArrowLeft", labels, "&tab=labels"],
    ["Home", cloud, ""], ["End", posts, "&tab=posts"],
  ] as const) {
    document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    expect(document.activeElement).toBe(tab);
    expect(tabs.filter((t) => t.tabIndex === 0)).toEqual([tab]);
    expect(tabs.filter((t) => t.getAttribute("aria-selected") === "true")).toEqual([tab]);
    const panel = document.getElementById(tab!.getAttribute("aria-controls")!)!;
    expect([...result.querySelectorAll("[role=tabpanel]:not([hidden])")]).toEqual([panel]);
    expect(panel.getAttribute("aria-labelledby")).toBe(tab!.id);
    expect(panel.tabIndex).toBe(0);
    expect(result.querySelector<HTMLElement>(".share")!.hidden).toBe(false);
    expect(location.search).toBe("?uid=81000000001" + suffix);
  }
  expect(history.length).toBe(length);
});

it("keeps a posts link selected when the empty cloud disappears", async () => {
  history.replaceState(null, "", "?uid=81000000001&tab=posts");
  let finish!: (response: Response) => void;
  fetchWords.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
  fetchMock.mockResolvedValueOnce(users({ 81000000001: withPosts }));
  await import("./main.ts");
  const active = () => result.querySelector("[role=tabpanel]:not([hidden])");
  await vi.waitFor(() => expect(active()?.textContent).toBe("自报家门1"));
  finish(Response.json({ replies: 0, words: [], posts: [] }));
  await vi.waitFor(() => expect(result.querySelector("#word-cloud")).toBeNull());
  expect(active()?.querySelector("a")?.getAttribute("aria-label")).toBe("自报家门 1");
  expect(location.search).toBe("?uid=81000000001&tab=posts");
});
