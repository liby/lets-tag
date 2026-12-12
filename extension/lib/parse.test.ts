import { ReplyObservation } from "@lets-tag/shared";
import { describe, expect, it } from "vitest";
import { hotText, parseContent } from "./parse.ts";

const el = (html: string): Element => {
  const p = document.createElement("p");
  p.innerHTML = html;
  return p;
};

// Markup shapes copied from a rendered NGA thread page; the words are synthetic.
const QUOTE = `<div class="quote">
<a href="/read.php?tid=1&amp;topid=2002&amp;page=1#pid2002Anchor" class="block_txt block_txt_c2" title="打开链接">+</a><a href="javascript:void(0)" class="block_txt block_txt_c0" title="快速浏览这个帖子">R</a> by  <a href="/nuke.php?func=ucp&amp;uid=10000002" class="userlink b">[<b class="block_txt" name="nameinit">某</b>人]</a> <span class="xtxt silver">(2026-12-02 18:48)</span><br><br>被引用的话<img class="smile_ac" src="https://img4.nga.cn/ngabbs/post/smile/ac15.png" alt="哭笑">
</div>`;
const COPY_HOOK = `<img src="about:blank" style="display:none" onerror="ubbcode.copyChk(this.parentNode,&quot;postcontent6&quot;)">`;

describe("parseContent", () => {
  it("keeps only the author's words and records the quoted floor", () => {
    const r = parseContent(el(`${QUOTE}<br>作者自己的话<br>第二行${COPY_HOOK}`));
    expect(r.own_text).toBe("作者自己的话\n第二行");
    expect(r.quoted).toEqual({ pid: 2002, uid: 10000002, text: "被引用的话[s:ac:哭笑]", images: [] });
    expect(r.image_only).toBe(false);
  });

  it("drops the Reply-to line but keeps the target floor", () => {
    const r = parseContent(
      el(`<b>Reply to <a href="/read.php?pid=3003">Reply</a> Post by <a href="nuke.php?func=ucp&uid=10000003">某人</a> (2026-12-02 18:50)</b><br>回他的话`),
    );
    expect(r.own_text).toBe("回他的话");
    expect(r.quoted).toEqual({ pid: 3003, uid: 10000003, text: "", images: [] });
  });

  it("separates a linked reply header, quoted lines and the author's own pictures", () => {
    const header = 'Reply to <a href="?topid=4004">+</a> by <a href="?uid=44">[某人]</a> <span>(昨天)</span>';
    const r = parseContent(el(`${header}<br><br>&gt; 主队稳赢<img src="https://example.org/a"><br>&gt; 你看呢<br>我不同意<img src="https://example.org/b">`));
    expect(r.quoted).toEqual({ pid: 4004, uid: 44, text: "主队稳赢[图片]\n你看呢", images: ["https://example.org/a"] });
    expect(r.own_text).toBe("我不同意[图片]");
    expect(r.images).toEqual(["https://example.org/b"]);
  });

  it("prefers the linked quote when a reply also repeats it in plain text", () => {
    const r = parseContent(el(`${QUOTE}&gt; 被引用的话<br><br>我的回答`));
    expect(r.quoted?.text).toBe("被引用的话[s:ac:哭笑]");
    expect(r.own_text).toBe("我的回答");
  });

  it("keeps an unattributed quotation separate without inventing a source", () => {
    const r = parseContent(el("&gt; 这局没了<br><br>我也这么想"));
    expect(r.quoted).toEqual({ pid: null, uid: null, text: "这局没了", images: [] });
    expect(r.own_text).toBe("我也这么想");
  });

  it("keeps interleaved answers in order and ignores links outside the header", () => {
    const r = parseContent(el('Reply to <a href="?topid=9">+</a><br>&gt; 上路？<br>不错<br>&gt; 下路？<br><a href="?uid=42">也行</a>'));
    expect(r.quoted).toEqual({ pid: 9, uid: null, text: "上路？\n下路？", images: [] });
    expect(r.own_text).toBe("不错\n也行");
  });

  it("keeps comparisons and ordinary prose with the author", () => {
    expect(parseContent(el("&gt;50% 就足够了<br>甲 &gt; 乙")).own_text).toBe(">50% 就足够了\n甲 > 乙");
    expect(parseContent(el("Reply to 怎么用？<br>正文")).own_text).toBe("Reply to 怎么用？\n正文");
  });

  it("marks floors that are only pictures and emoticons", () => {
    const r = parseContent(el(`<img src="https://img.nga.178.com/attachments/x.jpg"><img class="smile_ac" src="s.png" alt="偷笑">${COPY_HOOK}`));
    expect(r.own_text).toBe("[图片][s:ac:偷笑]");
    expect(r.image_only).toBe(true);
    expect(r.images).toEqual(["https://img.nga.178.com/attachments/x.jpg"]);
    expect(r.quoted).toBeNull();
  });

  it("keeps a picture NGA has not loaded yet in its place", () => {
    const lazy = `<img src="about:blank" data-srclazy="https://img.nga.cn/attachments/x.webp" data-srcorg="">`;
    const r = parseContent(el(`别人这么说：<br>${lazy}${lazy}<br>我不同意${COPY_HOOK}`));
    expect(r.own_text).toBe("别人这么说：\n[图片][图片]\n我不同意");
    expect(r.images).toEqual(["https://img.nga.cn/attachments/x.webp", "https://img.nga.cn/attachments/x.webp"]);
  });

  it("keeps the addresses of only the pictures left after the text is cut", () => {
    const img = (n: number) => `<img src="https://img.nga.178.com/attachments/${n}.jpg">`;
    const r = parseContent(el(`${"字".repeat(4990)}${img(1)}${"字".repeat(10)}${img(2)}`));
    expect(r.own_text).toHaveLength(5000);
    expect(r.images).toEqual(["https://img.nga.178.com/attachments/1.jpg"]);
  });

  it("sends an inline picture or an address the upload schema refuses as unknown, so one picture cannot fail the batch", () => {
    const inline = `<img src="data:image/png;base64,AAAA"><img src="DATA:image/png;base64,AAAA"><img src=" data:image/png;base64,AAAA">`;
    const pics = `${inline}<img src="https://img.nga.178.com/attachments/${"x".repeat(500)}.jpg">${'<img src="https://img.nga.178.com/attachments/1.jpg">'.repeat(120)}`;
    const r = parseContent(el(`看图${pics}`));
    expect(r.images.slice(0, 5)).toEqual(["", "", "", "", "https://img.nga.178.com/attachments/1.jpg"]);
    expect(ReplyObservation.shape.images.safeParse(r.images).success).toBe(true);
  });

  it("does not treat a bold line that merely mentions replies as Reply-to", () => {
    const r = parseContent(el(`<b>重点</b>：Reply to 不是开头`));
    expect(r.own_text).toBe("重点：Reply to 不是开头");
    expect(r.quoted).toBeNull();
  });
});

describe("hotText", () => {
  // NGA's hot reply box: the reply's own words, the copy hook, then 「…… [原帖]」 linking to the floor.
  const box = (words: string) =>
    el(`${words}<img src="about:blank" style="display:none" onerror="ubbcode.copyChk(this.parentNode,&quot;postcomment__2003&quot;)">…… <a href="/read.php?tid=1&amp;pid=2003&amp;to=1" target="_blank" class="silver">[原帖]</a>`);

  it("keeps the reply's words without NGA's link to the floor", () => {
    expect(hotText(box("这把下路换线换得好。"))).toEqual({ text: "这把下路换线换得好。", image_only: false });
  });

  it("excludes the quoted opinion from a hot reply", () => {
    expect(hotText(box("&gt; 肯定赢<br>真的吗？")).text).toBe("真的吗？");
  });

  it("marks a box with only pictures, emoticons aside, as a floor is marked", () => {
    expect(hotText(box(`<img src="https://img.nga.178.com/attachments/a.jpg">`))).toEqual({ text: "[图片]", image_only: true });
    expect(hotText(box(`<img src="https://img.nga.178.com/attachments/a.jpg"><img class="smile_ac" alt="哭笑">`)).image_only).toBe(true);
  });
});

