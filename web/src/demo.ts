import type { UserCard, UsersResponse } from "@lets-tag/shared";
import { demoWords } from "./cloud/demo.ts";

export const examples = {
  有词云和标签: "纸鸢七号",
  两人用过同一昵称: "蜜桃汽水",
  多人用过同一昵称: "栗子电台",
  "NGA 掉线，现用名": "夜航小船",
  "NGA 掉线，曾用名": "雨天小船",
  用曾用名查: "松子糖",
  没进成分表: "落日风筝",
  粘贴主页文字: "昵称：白云邮差 UID：81000000003",
  "只有 NGA 认识": "浅海邮局",
  有标签没昵称: "81000000003",
  "按 UID 补查昵称": "81000000012",
  收录的回复少: "雾里看星",
  "收录的回复多，没标签": "81000000005",
  只有相关发言: "81000000006",
  "UID 查不到": "81000000007",
  "粘贴两个 UID": "UID: 81000000001 UID: 81000000002",
  查询慢: "81000000008",
  查得太快: "81000000009",
  服务器出错: "81000000010",
  断网了: "81000000011",
};

const card: UserCard = {
  labels: [
    { name: "Mint", dir: 1, tier: 2, n: 8, evidence: [82000000001, 82000000002, 82000000003] },
    { name: "北岸队", dir: -1, tier: 2, n: 6, evidence: [82000000004, 82000000005] },
    { name: "Echo", dir: -1, tier: 1, n: 2, evidence: [82000000006] },
    { name: "星桥队", dir: 1, tier: 1, n: 3, evidence: [82000000007, 82000000008] },
    { name: "Pebble", dir: 1, tier: 1, n: 1, evidence: [82000000009] },
    { name: "白帆队", dir: -1, tier: 1, n: 1, evidence: [82000000010] },
  ],
  activity: { replies: 86, classified: 57 },
  style: "neutral",
  declared: [82000000011],
  related: [82000000012, 82000000013],
};
const empty: UserCard = { labels: [], declared: [], style: null, activity: { replies: 3, classified: 1 } };
const names = (current: string, ...former: string[]) => ({ current, former, seen_at: 1797200000 });
const users: UsersResponse["users"] = {
  81000000001: { card, names: names("纸鸢七号", "蜜桃汽水", "松子糖") },
  81000000002: { card: null, names: names("落日风筝", "栗子电台") },
  81000000003: { card: { ...empty, labels: card.labels.slice(0, 1) }, names: null },
  81000000004: { card: empty, names: names("雾里看星", "栗子电台") },
  81000000005: { card: { ...empty, activity: { replies: 18, classified: 12 } }, names: names("夜航小船", "雨天小船") },
  81000000006: { card: { ...empty, related: [82000000014] }, names: names("栗子电台") },
  81000000008: { card, names: names("蜜桃汽水") },
  81000000012: { card, names: null },
};

export async function ngaName(uid: number) {
  if (uid === 81000000012) return "浅海邮局";
  throw new Error("NGA unavailable");
}

export async function ngaUid(name: string) {
  if (name === "夜航小船" || name === "雨天小船") throw new Error("NGA unavailable");
  if (name === "浅海邮局") return 81000000012;
  const match = Object.keys(users).find((id) => users[id]?.names?.current === name);
  return match ? Number(match) : undefined;
}

export async function request(path: string, body: { name?: string; uids?: number[]; uid?: number } = {}) {
  if (path === "read-token") return Response.json({ token: "demo", expires_at: Math.floor(Date.now() / 1000) + 3600 });
  if (path === "users/words") return Response.json(demoWords(body.uid!));

  const uid = body.uids?.[0];
  await new Promise((resolve) => setTimeout(resolve, uid === 81000000008 ? 3500 : 180));
  if (uid === 81000000009) return new Response(null, { status: 429, headers: { "Retry-After": "90" } });
  if (uid === 81000000010) return new Response(null, { status: 503 });
  if (uid === 81000000011) throw new TypeError("Offline");

  const matches = Object.entries(users).filter(([id, { names }]) =>
    body.name ? names && [names.current, ...names.former].includes(body.name) : Number(id) === uid);
  return Response.json({
    table: { version: "demo", rule_ver: "S16.2", generated_at: 1797220800 },
    collect: false,
    users: Object.fromEntries(matches),
  } satisfies UsersResponse);
}
