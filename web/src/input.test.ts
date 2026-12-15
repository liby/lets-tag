import { expect, it } from "vitest";
import { asNickname, parseInput } from "./input.ts";

it.each(["Mr.Bean", "uid狂魔"])("accepts %s as a nickname", (name) => {
  expect(asNickname(name)).toBe(name);
});

it.each([
  "https://example.org", "www.example.org", "bbs.nga.cn",
  "nga.178.com", "bbs.ngacn.cc", "read.php", "thread?fid=12345",
  "tid=12345", "pid=12345", "我的uid81000000001", "UID 是 81000000001",
])("keeps %s out of nickname searches", (text) => {
  expect(asNickname(text)).toBeUndefined();
});

it.each([
  [" 9007199254740991 ", [Number.MAX_SAFE_INTEGER]],
  ["http://www.ngabbs.com/nuke.php?uid=81000000001&func=ucp", [81000000001]],
  ["个人主页（https://bbs.nga.cn/nuke.php?func=ucp&uid=81000000002）", [81000000002]],
  ["UID：81000000001，uid: 81000000002 UID 81000000003", [81000000001, 81000000002, 81000000003]],
  ["UID=81000000001 https://bbs.nga.cn/nuke.php?func=ucp&uid=81000000002 UID: 81000000001", [81000000001, 81000000002]],
  ["https://ngabbs.com/nuke.php?func=ucp&uid=81000000001&uid=81000000002", [81000000001, 81000000002]],
])("extracts distinct UIDs from %s", (text, uids) => {
  expect(parseInput(text).uids).toEqual(uids);
});

it.each([
  "0",
  "9007199254740992",
  "第 81000000001 楼",
  "UUID: 81000000001",
  "UID: -42 UID: 1.5 UID: 2e3",
  "https://ngabbs.com/nuke.php?func=ucp&uid=1e3",
  "https://ngabbs.com/read.php?tid=81000000001&pid=81000000002&func=ucp&uid=81000000003",
  "https://ngabbs.com.example.org/nuke.php?func=ucp&uid=81000000001",
  "https://bbs.nga.cn/nuke.php?func=other&uid=81000000001",
])("does not infer a person from %s", (text) => {
  expect(parseInput(text).uids).toEqual([]);
});

it("omits inferred or ambiguous nicknames", () => {
  const text = "昵称：纸鸢七号\nUID: 81000000001";
  expect(parseInput("纸鸢七号 UID: 81000000001").unverifiedNickname).toBeUndefined();
  expect(parseInput(text + " UID: 81000000002").unverifiedNickname).toBeUndefined();
  expect(parseInput(text + " 昵称：风筝二号").unverifiedNickname).toBeUndefined();
});
