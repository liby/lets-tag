/**
 * Where someone posts across all of NGA, from the first page of their reply history (`searchpost`), read with the
 * reader's own login and on request only, because `searchpost` is NGA's most throttled endpoint. `replies` is at most
 * NGA's page size of 20; `since` is the oldest of them, unix seconds.
 */
export type Haunts = { replies: number; since: number | null; boards: { name: string; n: number }[] } | { error: string };

/** One entry per reply, so a thread replied to twice appears twice. */
interface Topic {
  fid?: number | string;
  parent?: Record<string, unknown>;
  __P?: { postdate?: number | string };
}

const READ_ERROR = "暂时无法读取回帖记录，请稍后再试";

export function parseHaunts(text: string): Haunts {
  let data: { data?: { __T?: Record<string, Topic> }; error?: Record<string, string> };
  try {
    data = JSON.parse(text.replace(/^window\.script_muti_get_var_store=/, "").replace(/;?\s*$/, ""));
  } catch {
    return { error: READ_ERROR };
  }
  const err = data.error ? String(Object.values(data.error)[0] ?? "") : "";
  if (err.includes("登录")) return { error: "登录 NGA 后才能查" };
  // `2048` also means 服务器忙, so only the text identifies a deleted account.
  if (err.includes("无此用户")) return { error: "找不到这个账号" };
  if (err || !data.data) return { error: "NGA 暂时无法查询，请稍后再试" };
  const counts = new Map<string, number>();
  const replies = Object.values(data.data.__T ?? {});
  const dates = replies.map((t) => Number(t.__P?.postdate)).filter((d) => d > 0);
  for (const t of replies) {
    const name = typeof t.parent?.["2"] === "string" ? t.parent["2"] : `版面 ${t.fid}`;
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return {
    replies: replies.length,
    since: dates.length ? Math.min(...dates) : null,
    boards: [...counts].map(([name, n]) => ({ name, n })).sort((a, b) => b.n - a.n),
  };
}

export async function fetchHaunts(uid: number): Promise<Haunts> {
  try {
    const res = await fetch(`/thread.php?searchpost=1&authorid=${uid}&lite=js`, { credentials: "include" });
    return parseHaunts(new TextDecoder("gbk").decode(await res.arrayBuffer()));
  } catch {
    return { error: READ_ERROR };
  }
}
