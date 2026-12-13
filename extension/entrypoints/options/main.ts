import "../../lib/ui.css";
import "../../lib/page.css";
import { browser } from "wxt/browser";
import { BOARDS } from "@lets-tag/shared";
import { send } from "../../lib/messages.ts";
import { DELAY_MS } from "../../lib/queue.ts";
import { hidden, notes, settings, update, type Settings } from "../../lib/settings.ts";
import { fmtTime, h, type Child } from "../../lib/ui.ts";

const app = document.getElementById("app")!;
const HIDDEN_PER_PAGE = 20;
let hiddenPage = 0;

/** A heading, with hover text where the title alone doesn't say what the section is for, and the box under it. */
const section = (title: string, tip: string | null, ...children: Child[]) =>
  [h("h2", {}, tip ? h("span", { "data-tip": tip }, title) : title), h("section", {}, ...children)];

async function render(): Promise<void> {
  const [s, myNotes, hiddenList, { meta }] = await Promise.all([settings.getValue(), notes.getValue(), hidden.getValue(), send({ type: "lookup", uids: [] })]);
  const ruleVersion = meta.rule_ver?.replace(/^S\d+$/, "$&.0");
  const save = (patch: (current: Settings) => Partial<Settings>) => void update(settings, (current) => ({ ...current, ...patch(current) }));

  const check = (text: string, on: boolean, patch: (v: boolean, current: Settings) => Partial<Settings>) => {
    const input = h("input", { type: "checkbox" });
    input.checked = on;
    input.addEventListener("change", () => save((current) => patch(input.checked, current)));
    return h("label", {}, input, ` ${text}`);
  };
  const radio = (value: Settings["display"], text: string) => {
    const input = h("input", { type: "radio", name: "display" });
    input.checked = s.display === value;
    input.addEventListener("change", () => save(() => ({ display: value })));
    return h("label", {}, input, text);
  };

  const importInput = h("input", { type: "file", hidden: "", accept: "application/json" });
  importInput.addEventListener("change", async () => {
    const file = importInput.files?.[0];
    if (!file) return;
    const data = JSON.parse(await file.text()) as Record<string, unknown>;
    await update(notes, (current) => {
      const merged = { ...current };
      for (const [uid, text] of Object.entries(data)) if (/^\d+$/.test(uid) && typeof text === "string") merged[uid] = text;
      return merged;
    });
  });
  const exportNotes = () => {
    const url = URL.createObjectURL(new Blob([JSON.stringify(myNotes, null, 2)], { type: "application/json" }));
    h("a", { href: url, download: "lets-tag-notes.json" }).click();
    URL.revokeObjectURL(url);
  };

  const pages = Math.max(1, Math.ceil(hiddenList.length / HIDDEN_PER_PAGE));
  hiddenPage = Math.min(hiddenPage, pages - 1);
  const turn = (by: number) => () => {
    hiddenPage += by;
    void render();
  };
  app.replaceChildren(
    ...section("生效版面", "只在勾选的版面显示成分。开启上传后，也只上传这些版面的帖子", ...[...BOARDS].map(([fid, name]) =>
      check(name, s.boards.includes(fid), (on, current) => ({ boards: [...current.boards.filter((b) => b !== fid), ...(on ? [fid] : [])] })),
    )),
    ...section("标签", null,
      h("div", { class: "field" }, "发帖人的成分",
        h("div", { class: "seg" }, radio("show", "总是显示"), radio("hover", "鼠标移到昵称上时显示"))),
      h("hr", {}),
      check("显示带问号的疑似标签", s.showMid, (on) => ({ showMid: on })),
      check("没有立场标签时显示「端水大师」「乐子人」", s.showStyle, (on) => ({ showStyle: on })),
      check("显示本页成分和热评风向按钮", s.showBar, (on) => ({ showBar: on })),
    ),
    ...section("上传帖子", null,
      s.upload
        ? check(`上传我看到的帖子和回复（延迟 ${DELAY_MS[0] / 60_000}–${DELAY_MS[1] / 60_000} 分钟）`, true, (on) => ({ upload: on }))
        : h("div", {}, "未开启上传。", h("a", { href: browser.runtime.getURL("/welcome.html") }, "查看说明并开启")),
    ),
    ...section(`我的小本本（${Object.keys(myNotes).length} 条）`, "备注只保存在当前浏览器。换浏览器或重装扩展前，先导出备份。",
      h("button", { onclick: exportNotes }, "导出"), " ", h("button", { onclick: () => importInput.click() }, "导入"), importInput,
    ),
    ...section(`隐藏名单（${hiddenList.length} 人）`, null,
      hiddenList.length === 0 && h("div", { class: "note" }, "还没有隐藏任何人的成分。"),
      h("ul", {}, ...hiddenList.slice(hiddenPage * HIDDEN_PER_PAGE, (hiddenPage + 1) * HIDDEN_PER_PAGE).map((uid) =>
        h("li", {}, `UID ${uid} `, h("button", { onclick: () => void update(hidden, (current) => current.filter((u) => u !== uid)) }, "恢复显示")),
      )),
      pages > 1 && h("div", {},
        hiddenPage > 0 && h("button", { onclick: turn(-1) }, "上一页"), ` 第 ${hiddenPage + 1} / ${pages} 页 `,
        hiddenPage < pages - 1 && h("button", { onclick: turn(1) }, "下一页"),
      ),
    ),
    h("p", { class: "note" }, meta.generated_at
      ? `成分表 ${ruleVersion ? `${ruleVersion} 版本 · ` : ""}${fmtTime(meta.generated_at)} 更新${meta.synced ? "" : " · 皮城女警掉线了"}`
      : "成分表尚未同步。"),
  );
}

void render();
settings.watch(() => void render());
notes.watch(() => void render());
hidden.watch(() => void render());
