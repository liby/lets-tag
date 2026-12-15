import { NAME_MAX, uid, UsersByNameRequest } from "@lets-tag/shared";

export function parseUid(value: string): number | undefined {
  if (/^\d+$/.test(value)) return uid.safeParse(Number(value)).data;
}

const formats = [
  /^(\d+)$/,
  /(?<![?&\w])uid(?:\s*[:：=]\s*|\s+)(\d+)(?!\w|\.\d)/,
  /\bhttps?:\/\/[^\s，。；、！？【】（）<>"'),;]+/,
];
const fields = new RegExp(formats.map((pattern) => pattern.source).join("|"), "gi");
const profile = /^https?:\/\/(?:www\.)?(?:ngabbs\.com|bbs\.nga\.cn)\/nuke\.php\?([^#]+)/i;
const nickname = /(?:^|[\s，,；;【（(])昵称\s*[:：]\s*([^\s，,。；;）)】]+)/g;

function profileUids(url: string) {
  const params = new URLSearchParams(profile.exec(url)?.[1]);
  return params.get("func") === "ucp" ? params.getAll("uid") : [];
}

export function parseInput(text: string) {
  const uids = new Set<number>();
  for (const [field, bare, labeled] of text.trim().matchAll(fields)) {
    const digits = bare ?? labeled;
    for (const value of digits ? [digits] : profileUids(field)) {
      const uid = parseUid(value);
      if (uid !== undefined) uids.add(uid);
    }
  }

  const names = [...text.matchAll(nickname)];
  const pasted = names.length === 1 ? names[0]![1] : undefined;
  return {
    uids: [...uids],
    unverifiedNickname: uids.size === 1 && pasted && pasted.length <= NAME_MAX ? pasted : undefined,
  };
}

export function asNickname(text: string) {
  const name = UsersByNameRequest.safeParse({ name: text }).data?.name;
  if (!name) return;
  if (/:\/\/|\bwww\.|\b(?:ngabbs\.com|nga\.cn|178\.com|ngacn\.cc)\b|\.php\b|[?&][a-z_]+=/i.test(name)) return;
  if (/\b[tp]id=\d|\buid\s*[:：=是]?\s*[+-]?\d|[\t\r\n]|^[+\-\d.\s]+(?:e[+\-]?\d+)?$/i.test(name)) return;
  return name;
}
