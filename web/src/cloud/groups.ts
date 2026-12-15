import type { UserWords } from "@lets-tag/shared";

export interface Group {
  name: string;
  /** Indices into `words`, biggest first. */
  words: number[];
  patterns?: true;
}

export const ROW_MAX = 3;
export const PATTERN_GAP = "……";
export const SHARE_STAMP = "仅供娱乐";
export const patternText = ({ text, kind }: UserWords["words"][number]) => kind === "lead" ? text + PATTERN_GAP : PATTERN_GAP + text;
const REPEAT_MIN = 2;

const isPattern = (w: UserWords["words"][number]) => (w.kind === "lead" || w.kind === "tail") && w.n >= REPEAT_MIN;

export function groupWords(words: UserWords["words"]): Group[] {
  const all = words.map((_, i) => i);
  // The server ranks by total replies. Only break ties for the largest word.
  const feature = (list: number[]) => {
    const top = words[list[0]!]!.n;
    const tied = list.filter((i) => words[i]!.n === top);
    const lead = tied.find((i) => isPattern(words[i]!)) ?? tied.find((i) => words[i]!.kind === "meme") ?? list[0]!;
    return [lead, ...list.filter((i) => i !== lead)];
  };
  if (!all.length) return [];
  const frequent = all.filter((i) => words[i]!.n >= REPEAT_MIN);
  const rare = all.filter((i) => words[i]!.n < REPEAT_MIN);
  const groups: Group[] = frequent.length > ROW_MAX && rare.length
    ? [{ name: "张口就来", words: feature(frequent) }, { name: "一笔带过", words: feature(rare) }]
    : [{ name: "发言词云", words: feature(all) }];
  const patterns = all.filter((i) => isPattern(words[i]!));
  if (patterns.length && all.length > ROW_MAX) groups.push({ name: "招牌语录", words: patterns, patterns: true });
  return groups;
}
