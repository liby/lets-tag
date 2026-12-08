// Synthetic data only: no real NGA posts, uids or pids.
import type { GlossaryData } from "../src/glossary.ts";
import type { Distribution, HotAnswers, Purpose, ReplyAnswers, Stance, TowardOp } from "../src/answers.ts";

export const GLOSSARY: GlossaryData = {
  version: "gtest",
  entities: {
    "t:blg": { name: "BLG", desc: "BLG（测试战队甲）" },
    "t:tes": { name: "TES", desc: "TES（测试战队乙）" },
    "p:wei": { name: "Wei", desc: "Wei（测试打野）" },
    "p:theshy": { name: "TheShy", desc: "TheShy（测试上单）" },
    "p:knight": { name: "Knight", desc: "Knight（测试中单）" },
    "p:on": { name: "ON", desc: "ON（测试辅助）" },
  },
  forms: [
    { form: "blg", entity: "t:blg", term: "BLG", needs_context: false, gloss: "测试战队甲" },
    { form: "tes", entity: "t:tes", term: "TES", needs_context: false, gloss: "测试战队乙" },
    { form: "wei", entity: "p:wei", term: "Wei", needs_context: false, gloss: "测试打野" },
    { form: "bigwei", entity: "p:wei", term: "bigwei", needs_context: false, gloss: "测试打野的外号" },
    { form: "theshy", entity: "p:theshy", term: "TheShy", needs_context: false, gloss: "测试上单" },
    { form: "knight", entity: "p:knight", term: "Knight", needs_context: false, gloss: "测试中单" },
    { form: "左手", entity: "p:knight", term: "左手", needs_context: false, gloss: "测试中单的称呼" },
    { form: "太守", entity: "p:knight", term: "太守", needs_context: true, gloss: "也是常用词" },
    { form: "on", entity: "p:on", term: "ON", needs_context: false, gloss: "测试辅助" },
    { form: "hz", entity: null, term: "hz", needs_context: false, gloss: "测试粉丝群体" },
    { form: "宫斗", entity: null, term: "宫斗", needs_context: true, gloss: "常用词" },
    { form: "[s:ac:偷笑]", entity: null, term: "[s:ac:偷笑]", needs_context: false, gloss: "表情" },
  ],
  chu_words: [],
};

export const stance = (support: number, oppose: number): Stance => ({ support, oppose, neutral: Math.max(0, 1 - support - oppose), not_about: 0 });

export interface AnswerSpec {
  /** [p_support, p_oppose] per candidate, in the order of the keys the answers are built for. */
  stances?: [number, number][];
  purpose?: Partial<Distribution<Purpose>>;
  sarcasm?: number;
  insult?: number;
  /** How strongly the author feels per candidate, in key order; left out, the answers are from a prompt that did not ask. */
  strong?: number[];
  self_declared?: number;
  toward_op?: Partial<Distribution<TowardOp>>;
}

const stancesOf = (spec: AnswerSpec, keys: string[]) => Object.fromEntries(keys.map((k, i) => [k, stance(...(spec.stances?.[i] ?? [0, 0]))]));

/** A reading of a reply whose candidates have the entity keys `keys`, with a probability for every option. */
export function replyAnswers(spec: AnswerSpec, keys: string[]): ReplyAnswers {
  return {
    stances: stancesOf(spec, keys),
    purpose: { argue: 0, cheer: 0, attack: 0, troll: 0, mediate: 0, info: 0, offtopic: 0, ...(spec.purpose ?? { argue: 0.6, cheer: 0.3, troll: 0.1 }) },
    sarcasm: spec.sarcasm ?? 0.1,
    insult: spec.insult ?? 0.1,
    selfDeclared: spec.self_declared ?? 0.05,
    ...(spec.strong && { strong: Object.fromEntries(keys.map((k, i) => [k, spec.strong![i] ?? 0])) }),
  };
}

export function hotAnswers(spec: AnswerSpec, keys: string[]): HotAnswers {
  return { stances: stancesOf(spec, keys), towardOp: { agree: 0, disagree: 0, neither: 0, ...(spec.toward_op ?? { neither: 1 }) } };
}
