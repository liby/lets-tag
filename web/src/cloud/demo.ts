import type { UserWords } from "@lets-tag/shared";
import type { Mark, WordKind } from "./types.ts";

export const KINDS: Record<string, WordKind> = {
  北岸队: "name", 星桥队: "name", 纸鸢: "name", 青柠: "name", Zephyrin: "name", 小北: "name", 石榴: "name",
  上单: "game", 打野: "game", 中单: "game", 世界赛: "game", 版本: "game", 团战: "game", 对线: "game", 季后赛: "game", 决赛: "game", 下路: "game",
  阴阳怪气: "meme", 绷不住: "meme", 好家伙: "meme", 带节奏: "meme", 节目效果: "meme",
  说实话: "lead", 有一说一: "lead", 不是哥们: "lead", 是吧: "tail", 懂的都懂: "tail",
};

const REPLIES: Record<number, string[]> = {
  81000000001: [
    "说实话纸鸢这个版本的上单对线就是强，北岸队打野来了也没用，是吧",
    "有一说一，青柠昨天团战那波开得好家伙，我直接绷不住",
    "不是哥们，世界赛前说星桥队下路不行的人呢？懂的都懂",
    "说实话这季后赛看得我心累，Zephyrin 中单被针对成那样，团战还能打。最后那波他先绕到河道等队友，等对面交完技能才进场，差一点就翻过来了。",
    "纸鸢又在直播间阴阳怪气了，节目效果拉满，是吧",
    "北岸队这个版本打野节奏太慢，决赛前得改",
    "不是哥们，小北对线输了就输了，别带节奏",
    "有一说一石榴这把下路处理得可以，懂的都懂",
    "说实话我就想看纸鸢和青柠在决赛碰一碰",
    "昨天那场我是一直看到凌晨的，前两局都还算正常发挥，第三局开始节奏就完全乱了。说实话青柠这个打野路线我到现在也没看懂，先去下路又回上半区，团战的时候人又不在，赛后采访还说是版本理解问题，我只能说下次别这么打了。",
    "星桥队上单今天好家伙，对线单杀两次",
    "这帖子又开始带节奏了是吧",
    "季后赛北岸队还是那个北岸队，团战绷不住",
    "青柠打野路线很怪，但是有效",
  ],
  81000000003: ["这把上单对线强", "打野来了"],
};

export function demoWords(uid: number): UserWords {
  const replies = REPLIES[uid] ?? [];
  const byWord = new Map<string, number[]>();
  replies.forEach((text, i) => {
    for (const w of Object.keys(KINDS)) {
      if (text.includes(w)) byWord.set(w, [...(byWord.get(w) ?? []), i]);
    }
  });
  const words = [...byWord].map(([text, posts]) => ({ text, kind: KINDS[text]!, n: posts.length, posts }))
    .sort((a, b) => b.n - a.n);
  const now = Math.floor(Date.now() / 1000);
  const posts = replies.map((text, i) => {
    const marks = words.flatMap(({ text: w }, index) =>
      [...text.matchAll(new RegExp(w, "g"))].map((m): Mark => [m.index, m.index + w.length, index]));
    const ageDays = i * 3;
    return {
      pid: uid * 100 + i,
      tid: 83000000001 + (i % 4),
      posted_at: now - ageDays * 86400,
      excerpts: ageDays >= 30 ? [] : [{ text, marks: marks.sort(([a], [b]) => a - b) }],
    };
  });
  return { replies: replies.length, words, posts };
}
