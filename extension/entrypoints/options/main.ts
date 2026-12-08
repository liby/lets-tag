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

  const importInput = h("input", { type: "file", accept: "application/json" });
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
    ...section("在哪些版面上岗", "只在勾选的版面显示成分、上传看到的回复；没勾的版面，插件什么都不做", ...[...BOARDS].map(([fid, name]) =>
      check(`${name} (${fid})`, s.boards.includes(fid), (on, current) => ({ boards: [...current.boards.filter((b) => b !== fid), ...(on ? [fid] : [])] })),
    )),
    ...section("标签", null,
      h("div", { class: "field" }, "发帖人的成分",
        h("div", { class: "seg" }, radio("show", "总是显示"), radio("hover", "悬停在昵称时显示"))),
      h("hr", {}),
      check("也显示疑似的标签（写成「X 黑?」）", s.showMid, (on) => ({ showMid: on })),
      check("没有立场标签时显示「端水大师」「乐子人」", s.showStyle, (on) => ({ showStyle: on })),
      check("帖子顶部显示本页成分和热评风向", s.showBar, (on) => ({ showBar: on })),
    ),
    ...section("数据贡献", "成分表是装了插件的人看帖时上传的回复攒出来的；关掉后照样能查成分",
      // Turning it on goes through the welcome page, so a reader agrees with the full disclosure in view.
      s.upload
        ? check(`把我看到的回复交给皮城女警查成分（延迟 ${DELAY_MS[0] / 60_000}–${DELAY_MS[1] / 60_000} 分钟上传，不含我的 NGA 账号）`, true, (on) => ({ upload: on }))
        : h("div", {}, "没有开启。不贡献也照样能查成分。 ", h("a", { href: browser.runtime.getURL("/welcome.html") }, "看说明后开启")),
      h("div", { class: "note" }, "服务端只判断提到选手、战队的回复和热点回复，每天处理的数量有上限。"),
    ),
    ...section(`我的小本本（${Object.keys(myNotes).length} 条）`, "你在成分页给人写的备注，只存在这个浏览器里；换浏览器或重装插件前先导出",
      h("button", { onclick: exportNotes }, "导出"), " 导入：", importInput,
    ),
    ...section(`隐藏了成分的人（${hiddenList.length} 人）`, null,
      hiddenList.length === 0 && h("div", { class: "note" }, "还没有。"),
      h("ul", {}, ...hiddenList.slice(hiddenPage * HIDDEN_PER_PAGE, (hiddenPage + 1) * HIDDEN_PER_PAGE).map((uid) =>
        h("li", {}, `UID ${uid} `, h("button", { onclick: () => void update(hidden, (current) => current.filter((u) => u !== uid)) }, "恢复显示")),
      )),
      pages > 1 && h("div", {},
        hiddenPage > 0 && h("button", { onclick: turn(-1) }, "上一页"), ` 第 ${hiddenPage + 1} / ${pages} 页 `,
        hiddenPage < pages - 1 && h("button", { onclick: turn(1) }, "下一页"),
      ),
    ),
    h("p", { class: "note" }, meta.generated_at
      ? `成分表 ${meta.rule_ver ? `${meta.rule_ver} 版本 · ` : ""}${fmtTime(meta.generated_at)} 更新${meta.synced ? "" : " · 皮城女警掉线了"}`
      : "成分表还没下载下来。"),
  );
}

void render();
settings.watch(() => void render());
notes.watch(() => void render());
hidden.watch(() => void render());
