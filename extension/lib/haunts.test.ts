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
    expect(parseHaunts(wrap({ error: { 0: "2048:无此用户" } }))).toEqual({ error: "这个账号已经没了" });
    expect(parseHaunts(wrap({ error: { 0: "2048:服务器忙" } }))).toEqual({ error: "NGA 嫌查得太快，等会儿再试" });
    expect(parseHaunts("<html>503</html>")).toEqual({ error: "NGA 没正常回话，等会儿再试" });
  });
});
