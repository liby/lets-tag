import "../../lib/page.css";
import { LOOKUP_CACHE_MS } from "../../lib/config.ts";
import { CHECK_REPLY, OPTOUT_SUMMARY, PRIVACY_URL, UPLOAD_CHOICE } from "../../lib/intro.ts";
import { DELAY_MS } from "../../lib/queue.ts";
import { settings, update } from "../../lib/settings.ts";
import { h } from "../../lib/ui.ts";

document.getElementById("check-reply")!.textContent = CHECK_REPLY;
document.querySelector<HTMLAnchorElement>("#privacy")!.href = PRIVACY_URL;
const app = document.getElementById("app")!;
let declined = false;

async function render(): Promise<void> {
  const { upload } = await settings.getValue();
  if (upload || declined) {
    app.replaceChildren(
      h("h2", {}, upload ? "已开启上传" : "未开启上传"),
      h("p", {}, "刷新已打开的帖子，就能查看成分。"),
    );
    return;
  }

  // Keep the disclosure visible before consent, even when the details are closed.
  app.replaceChildren(
    h("h2", {}, "要给皮城女警递条线索吗？"),
    h("p", {}, UPLOAD_CHOICE),
    h("p", {}, "同意后，扩展会上传你在所选版面看到的帖子。项目服务器会收到标题、主楼开头、署名回复、作者编号和昵称、引用和图片地址。扩展会尽量把引文和回复者自己的话分开。"),
    h("p", {}, "我们会把相关回复、上下文和配图交给第三方 AI 服务判断立场。维护者会抽查部分回复。"),
    h("p", {}, "Web 端能用 UID、个人主页链接或昵称（含曾用名）查一个账号的成分、人设和近一年的用词，还能生成图片，方便分享。按 UID 查时，Web 端只向项目服务器查昵称。服务器会长期保留提取的词，回复摘录只显示 30 天。隐藏成分后，服务器仍会提词，Web 端暂停显示用词和摘录。"),
    h("details", {},
      h("summary", {}, "上传细节和保存期限"),
      h("p", {}, `每页延迟 ${DELAY_MS[0] / 60_000}–${DELAY_MS[1] / 60_000} 分钟上传。上传内容还包括版面、页码、帖子和回复编号、楼号、发帖时间、首页热评和随机安装编号。匿名回复不上传。`),
      h("p", {}, "服务器长期保留经核验的现用名和曾用名。卡片会列出曾用名。从未通过核验的昵称会在最后一次被看到的 30 天后，连同相关的安装编号和时间记录一起删除。"),
      h("p", {}, OPTOUT_SUMMARY),
      h("p", {}, "发给 AI 时用字母代替作者，不附昵称和账号编号。回复原文通常保存 30 天，判断结果会保留。最多 1000 条人工标注的样本及上下文会长期保存。样本里的作者隐藏成分时，服务器会删除这组样本原文，保留人工判断。引用的主楼也算在内。隐藏到期后，删掉的原文不会恢复。后来收到的楼主编号会按期清除。清除后认不出作者，单凭这个编号就找不到旧样本。只收到楼主编号、没有主楼开头时，服务器也会检查楼主是否隐藏了成分。核对不上作者时，服务器会保留样本，停止使用。隐藏期间重新认出作者，仍会删除样本原文。清理楼主身份存疑的记录时，也会删掉主楼开头和同帖回复里引用的主楼原话、图片地址。比较 AI 的判断时，上下文有人隐藏成分、内容有变或无法核实，就不用这批结果。"),
      h("p", {}, `查询结果在浏览器里缓存 ${LOOKUP_CACHE_MS / 60_000} 分钟。服务器按 IP 和查询凭证编号分别计数，限制查询频率。计数只在内存中保留，最长 24 小时。点「查看风向」会发送帖子和热评编号，不带凭证。提交纠错或隐藏自己的成分时，会附带随机安装编号。`),
    ),
    h("div", { class: "actions" },
      h("button", { onclick: () => void update(settings, (current) => ({ ...current, upload: true })) }, "同意上传"),
      h("button", { class: "plain", onclick: () => { declined = true; void render(); } }, "暂不上传"),
    ),
  );
}

void render();
settings.watch(() => void render());
