import { expect, it } from "vitest";
import { encodeName, ngaReply } from "./nga.ts";

it("encodes an ideographic space with its first GBK byte pair", () => {
  expect(encodeName("浅海\u3000邮局")).toBe("%c7%b3%ba%a3%a1%a1%d3%ca%be%d6");
});

it("posts a UID for a match and null only when NGA reports a missing user", () => {
  const missing = {
    error: { 0: "2048:找不到用户", 1: "", 2: "" },
    data: { __MESSAGE: { 0: 2048, 1: "找不到用户", 3: 200 } },
  };
  expect(ngaReply({ data: { 0: { uid: 81000000007 } } })).toBe(81000000007);
  expect(ngaReply(missing)).toBeNull();
  expect(ngaReply({ error: { 0: "2048:请先登录" } })).toBe(false);
  expect(ngaReply({ error: { 0: "查询失败：找不到用户" } })).toBeNull();
  expect(ngaReply(undefined)).toBe(false);
});

it("posts only the nickname for a UID lookup", () => {
  const profile = { uid: 81000000007, username: "浅海邮局", location: "纸鸢岛" };
  expect(ngaReply({ data: { 0: profile } }, true)).toBe("浅海邮局");
  expect(ngaReply({ error: { 0: "找不到用户" } }, true)).toBeNull();
});
