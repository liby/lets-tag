import "../../lib/page.css";
import { browser } from "wxt/browser";
import { DELAY_MS } from "../../lib/queue.ts";
import { settings, update } from "../../lib/settings.ts";
import { h } from "../../lib/ui.ts";

// The Chrome Web Store requires this disclosure in the extension's own interface and a deliberate agreement before
// anything is uploaded. It summarizes 「隐私和数据」 in README.md; change both together.
const PRIVACY_URL = "https://github.com/liby/lets-tag#隐私和数据";

const app = document.getElementById("app")!;

async function render(): Promise<void> {
  const { upload } = await settings.getValue();
  const choose = (on: boolean) => () => void update(settings, (current) => ({ ...current, upload: on }));
  app.replaceChildren(
    h("p", {}, "装好了。打开 NGA 英雄联盟版面的帖子，发帖人「级别、威望」下面会多一行成分，悬停昵称能看到每个标签的证据楼。标签是模型读回复判断的，仅供娱乐。"),
    h("h2", {}, "帮皮城女警查成分吗？"),
    h("section", {},
      h("p", {}, "成分表是装了插件的人看帖时上传的回复攒出来的。你点同意之后插件才开始上传；不同意也照样能查成分。"),
      h("ul", {},
        h("li", {}, "上传什么：你在这几个版面打开的帖子页上，帖子的编号、版面、标题、页码、主楼开头和楼主 uid；每个署名回帖的 pid、作者 uid、楼号、时间、作者本人的话、被引用的话和其中的图片地址；第 1 页的热点回复。匿名楼不上传。"),
        h("li", {}, "不上传什么：你的 NGA 账号和 cookie、小本本、隐藏名单、你悬停看了谁。"),
        h("li", {}, `怎么上传：只带一个和 NGA 账号无关的随机 install id，每一页在本机随机等 ${DELAY_MS[0] / 60_000}–${DELAY_MS[1] / 60_000} 分钟再上传。`),
        h("li", {}, "交给谁：存在本项目的服务端。提到选手、教练、战队的回复，连同同一帖里的几楼上下文，会发给 Anthropic 的 Claude 和 OpenAI 的模型判断立场，作者用字母代称，不带 uid 和昵称。运营者会人工看一部分回复，检查模型判得准不准。"),
        h("li", {}, "存多久：回复原文在服务端存 30 天后清空，判断结果留下来算成分。"),
        h("li", {}, "另外：点「热评风向」时插件会把帖子编号发给服务端；点「查错了」「这是我」时会带上 install id。"),
      ),
      h("p", {}, "完整的说明见 ", h("a", { href: PRIVACY_URL, target: "_blank" }, "隐私和数据"), "。"),
      h("div", { class: "actions" },
        h("button", { onclick: choose(true) }, "同意，开始贡献"),
        h("button", { class: "plain", onclick: choose(false) }, "先不贡献"),
      ),
      h("p", { class: "note" }, upload ? "已开启数据贡献，随时可以在设置里关掉。" : "现在没有上传任何东西。想贡献的时候再回到这一页，或者在设置里打开。"),
    ),
    h("p", { class: "note" }, "在哪些版面生效、标签怎么显示，可以在", h("a", { href: browser.runtime.getURL("/options.html") }, "设置"), "里改。"),
  );
}

void render();
settings.watch(() => void render());
