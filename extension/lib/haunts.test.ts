import { describe, expect, it } from "vitest";
import { parseHaunts } from "./haunts.ts";

const wrap = (o: unknown) => `window.script_muti_get_var_store=${JSON.stringify(o)};`;
const reply = (fid: number, postdate: number, name?: string) => ({ tid: fid * 10, fid, __P: { postdate }, ...(name ? { parent: { 0: fid, 2: name } } : {}) });

describe("parseHaunts", () => {
  it("counts reply-history replies per NGA board name, most first, since the oldest", () => {
    const __T = { 0: reply(-7, 400, "网事杂谈"), 1: reply(479, 300, "联盟赛事"), 2: reply(-7, 200, "网事杂谈"), 3: reply(564, 100) };
    expect(parseHaunts(wrap({ data: { __T } }))).toEqual({
      replies: 4,
      since: 100,
      boards: [
        { name: "网事杂谈", n: 2 },
        { name: "联盟赛事", n: 1 },
        { name: "版面 564", n: 1 },
      ],
    });
  });

  it("tells a missing login and a deleted account apart from throttling", () => {
    expect(parseHaunts(wrap({ error: { 0: "2048:你必须登录" } }))).toEqual({ error: "登录 NGA 后才能查" });
    expect(parseHaunts(wrap({ error: { 0: "2048:无此用户" } }))).toEqual({ error: "找不到这个账号" });
    expect(parseHaunts(wrap({ error: { 0: "2048:服务器忙" } }))).toEqual({ error: "NGA 暂时无法查询，请稍后再试" });
    expect(parseHaunts("<html>503</html>")).toEqual({ error: "暂时无法读取回复记录，请稍后再试" });
  });

  it("links the latest reply per LoL thread, skipping opening posts and keeping the page count", () => {
    const post = (tid: number, pid: number, fid = 479) => ({ tid, fid, __P: { pid: String(pid), postdate: pid } });
    const __T = [post(8, 20, 99), post(3, 0), post(7, 19), post(7, 18), post(6, 17, 510557), post(5, 16, -152678), post(4, 15)];
    expect(parseHaunts(wrap({ data: { __T } }))).toMatchObject({ replies: 7, recent: [19, 17, 16] });
  });
});
