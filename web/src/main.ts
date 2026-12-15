import { cardStatus, nameKey, uid, visibleLabels, type UsersResponse } from "@lets-tag/shared";
import { z } from "zod/mini";
import { byName, demo, lookup, RateLimit, words } from "./api.ts";
import { loadBrush, mountCloud, type CloudView } from "./cloud/cloud.ts";
import { info } from "./info.ts";
import { asNickname, parseInput, parseUid } from "./input.ts";
import { ngaName, ngaUid } from "./nga.ts";
import { loadShare, renderResult, type Person } from "./result.ts";
import { applyStrokes } from "./strokes.ts";
import { load, save } from "./storage.ts";
import { button, el } from "./ui.ts";

applyStrokes(document.documentElement);
const form = document.querySelector("form")!;
const input = form.querySelector("input")!;
const result = document.querySelector<HTMLElement>("#result")!;
const recent = document.querySelector<HTMLElement>("#recent")!;

const optout = document.querySelector<HTMLButtonElement>("footer button")!;
const note = info(optout, "optout-info");
note.append(document.querySelector<HTMLTemplateElement>("#optout-help")!.content);
optout.after(note);

const RECENT_MAX = 10;
const historyKey = demo ? "lets-tag.demo.recent" : "lets-tag.recent";
const Recent = z.array(z.object({ uid, name: z.string() }));
let entries = Recent.safeParse(load(historyKey)).data ?? [];

function showRecent() {
  if (!entries.length) return recent.replaceChildren();
  const list = el("details");
  list.open = recent.querySelector("details")?.open ?? false;
  list.append(el("summary", "", "最近查过"));
  for (const { uid, name } of entries) {
    const id = "UID：" + uid;
    const revisit = button(name || id, () => select({ uid }));
    if (name) revisit.append(el("small", "uid", id));
    const remove = button("×", () => updateRecent(entries.filter((row) => row.uid !== uid)), "icon");
    remove.setAttribute("aria-label", `删除查询记录，${name ? name + "，" : ""}UID ${uid}`);
    list.append(el("div", "recent-row", revisit, remove));
  }
  list.append(button("清空记录", () => updateRecent([])));
  recent.replaceChildren(list);
}

function updateRecent(rows: typeof entries) {
  entries = rows;
  save(historyKey, rows.length ? rows : null);
  if (!result.hasChildNodes()) showRecent();
}

const WAIT_DELAY_MS = 200;
const WAIT_MIN_MS = 700;

function reticle() {
  const ring = el("i", "ring");
  const angle = Math.random() * 2 * Math.PI;
  function point(name: string, a: number, r: number) {
    ring.style.setProperty(name, `translate(${r * Math.cos(a)}px, ${r * Math.sin(a)}px)`);
  }
  point("--start", angle, 10 + Math.random() * 2);
  point("--past", angle + Math.PI + Math.random() * 0.6 - 0.3, 7 + Math.random() * 2);
  point("--near", angle + 0.5, 4);
  point("--drift", angle - Math.PI / 2, 8);
  point("--back", angle + Math.PI / 2, 5);
  return ring;
}

let minimumWait: Promise<void> | undefined;
let sequence = 0;
async function lockTarget(id: number) {
  await minimumWait;
  if (id !== sequence) return;
  const ring = result.querySelector(".waiting .ring");
  if (!ring) return;
  ring.classList.add("locked");
  const lock = ring.getAnimations().find((a) => a instanceof CSSAnimation && a.animationName === "lock");
  await lock?.finished.catch(() => {});
}

async function run(search: (id: number, font: Promise<string>) => Promise<void>) {
  const id = ++sequence;
  const ring = result.querySelector(".waiting .ring");
  if (ring) ring.classList.remove("locked");
  else minimumWait = undefined;
  const timer = setTimeout(() => {
    if (id !== sequence || minimumWait) return;
    const lines = el("span", "lines", reticle());
    for (const text of ["让子弹飞一会儿", "约德尔诱捕器已就位"]) {
      lines.append(el("span", "", text, el("i", "dots")));
    }
    lines.setAttribute("aria-hidden", "true");
    result.replaceChildren(el("p", "waiting", el("span", "announcement", "正在查成分…"), lines));
    minimumWait = new Promise((resolve) => setTimeout(resolve, WAIT_MIN_MS));
  }, WAIT_DELAY_MS);
  try {
    await search(id, loadBrush());
  } catch (error) {
    await minimumWait;
    if (id !== sequence) return;
    console.warn("[lets-tag] lookup failed", error);
    const message = error instanceof RateLimit
      ? `手速太快了，歇 ${error.seconds} 秒再查吧。`
      : "查询失败，请检查网络或稍后重试。";
    result.replaceChildren(el("p", "error", message), button("重试", () => run(search)));
  } finally {
    clearTimeout(timer);
  }
}

function show(person: Person, switcher?: HTMLElement) {
  input.value = String(person.uid);
  run(async (id, font) => {
    const vocabulary = words(person.uid).catch(() => undefined);
    const data = await lookup(person.uid);
    if (id !== sequence) return;
    const user = data.users[person.uid];
    let confirmed = person.confirmed || user?.names?.current;
    if (user?.card && !confirmed) {
      confirmed = await (demo?.ngaName ?? ngaName)(person.uid).catch(() => undefined);
    }
    await lockTarget(id);
    if (id !== sequence) return;
    const view: Promise<CloudView | null> = vocabulary.then((data) => {
      if (id !== sequence) return null;
      const mounted = mountCloud(cloud, data, font);
      if (!mounted.groups.length) dropCloud();
      return mounted;
    });
    const { name, cloud, dropCloud } = renderResult(result, { ...person, confirmed }, data, view, switcher);
    if (user?.card) {
      void Promise.all([vocabulary, font]).then(() => {
        const idle = window.requestIdleCallback ?? window.setTimeout;
        idle(() => { if (id === sequence) void loadShare(); });
      });
    }
    const rest = entries.filter((entry) => entry.uid !== person.uid);
    updateRecent([{ uid: person.uid, name }, ...rest].slice(0, RECENT_MAX));
  });
}

function select(person: Person, switcher?: HTMLElement) {
  history.pushState(null, "", `?uid=${person.uid}`);
  show(person, switcher);
}

type Match = Person & { current?: boolean };

function choose(people: Match[], pick = select, matches?: UsersResponse["users"], ngaUnavailable = false) {
  result.replaceChildren(el("p", "status", people.length ? "要查哪位？" : cardStatus(undefined, true)!));
  if (ngaUnavailable) result.append(el("p", "note", "暂时没法确认谁在 NGA 用这个昵称。"));
  for (const person of people) {
    const { uid, confirmed } = person;
    const { card, names } = matches?.[uid] ?? {};
    const choice = button(confirmed || names?.current || "UID：" + uid, () => pick(person));
    if (matches) {
      const context = person.current ? "现用这个昵称" : "曾用这个昵称";
      const count = matches[uid] ? `${card ? visibleLabels(card, true).length : 0} 个标签` : "标签数未知";
      choice.append(el("small", "", `${context} · UID：${uid} · ${count}`));
    }
    result.append(choice);
  }
}

function showNames(people: Match[], users: UsersResponse["users"]) {
  const holder = people[0]!;
  const count = people.length - 1;
  const others = button(`还有 ${count} 人曾用这个昵称`, () => {
    if (count === 1) return switchTo(people[1]!);
    ++sequence;
    choose(people, switchTo, users);
  });
  const back = button("看谁现在用这个昵称", () => switchTo(holder));
  function switchTo(person: Person) {
    history.replaceState(null, "", `?uid=${person.uid}`);
    show(person, person === holder ? others : back);
  }
  select(holder, others);
}

function submit(text: string) {
  ++sequence;
  const { uids, unverifiedNickname } = parseInput(text);
  if (uids.length === 1) return select({ uid: uids[0]!, pasted: unverifiedNickname });
  if (uids.length) return choose(uids.map((uid) => ({ uid })));

  const name = asNickname(text);
  if (!name) {
    result.textContent = "请输入 NGA UID、昵称，或粘贴个人主页链接。";
    return;
  }

  run(async (id) => {
    const resolveName = demo?.ngaUid ?? ngaUid;
    const current = resolveName(name).then((uid) => ({ uid }), (error: unknown) => ({ error }));
    const [nga, { users }] = await Promise.all([current, byName(name)]);
    if (id !== sequence) return;
    const ids = new Set(Object.keys(users).map(Number));
    const unavailable = "error" in nga;
    if (unavailable && !ids.size) throw nga.error;
    if (!unavailable && nga.uid) ids.add(nga.uid);
    const key = nameKey(name);
    const people = [...ids].map((uid) => ({
      uid,
      confirmed: !unavailable && uid === nga.uid ? name : undefined,
      current: unavailable ? nameKey(users[uid]?.names?.current ?? "") === key : uid === nga.uid,
    }));
    if (people.length === 1 && (!unavailable || people[0]!.current)) return select(people[0]!);
    people.sort((a, b) => Number(b.current) - Number(a.current));
    if (people[0]?.current && !people[1]?.current) return showNames(people, users);
    await lockTarget(id);
    if (id === sequence) choose(people, select, users, unavailable);
  });
}

form.onsubmit = (event) => {
  event.preventDefault();
  submit(input.value);
};

form.querySelector<HTMLButtonElement>(".search .icon")!.onclick = () => {
  input.value = "";
  input.focus();
};

input.onpaste = (event) => {
  const text = event.clipboardData?.getData("text/plain");
  if (!text?.match(/[\r\n]/)) return;
  event.preventDefault();
  // Search inputs strip newlines, which could join two lines into a nickname or UID.
  input.setRangeText(text.replace(/[\r\n]+/g, "\t"), input.selectionStart!, input.selectionEnd!, "end");
};

function restore() {
  const uid = parseUid(new URLSearchParams(location.search).get("uid") ?? "");
  result.classList.toggle("home", !uid);
  if (uid) return show({ uid });
  ++sequence;
  input.value = "";
  result.replaceChildren();
  showRecent();
}

if (demo) {
  const menu = el("div", "examples");
  const list = el("details", "dev-badge", el("summary", "", "DEV · 虚构样例"), menu);
  document.addEventListener("click", (event) => {
    if (list.open && !event.composedPath().includes(list)) list.open = false;
  });
  for (const [label, text] of Object.entries(demo.examples)) {
    menu.append(button(label, () => {
      list.open = false;
      input.value = text;
      submit(text);
    }));
  }
  document.querySelector("main")!.append(list);
}

window.onpopstate = restore;
restore();
