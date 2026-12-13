import { labelText, MAX_CARD_POSTS, STYLE_TEXT, type HotReply, type Label, type UserCard } from "@lets-tag/shared";

interface Tag {
  text: string;
  dir: 1 | -1 | 0; // 0 = style tag
  mid: boolean; // shown with a trailing "?"
}

export interface FloorTags {
  tags: Tag[];
  more: boolean; // labels past FLOOR_MAX, left to the card
}

/** Labels written under a name; past this, the floor ends in 「⋮」 and the card lists them all. */
const FLOOR_MAX = 3;
/** One-person entries a 成分栏 line writes out before folding them; see barSides. */
const BAR_SINGLES_MAX = 3;

/** Below this many replies a person has no settled record yet. */
const UNSETTLED_REPLIES = 8;

export const visibleLabels = (card: UserCard, showMid: boolean): Label[] =>
  (card.cardOnly ?? card.labels)
    .filter((l) => !l.disputed && (l.tier === 2 || showMid))
    .sort((a, b) => b.tier - a.tier || b.n - a.n || b.dir - a.dir || a.name.localeCompare(b.name, "en"));

const floorLabels = (card: UserCard, showMid: boolean) =>
  card.cardOnly ? [] : visibleLabels(card, showMid).filter((l) => l.tier === 2 || l.n > 1);

export function floorTags(card: UserCard, opts: { showMid: boolean; showStyle: boolean }): FloorTags {
  const labels = floorLabels(card, opts.showMid);
  const tags: Tag[] = labels.slice(0, FLOOR_MAX).map((l) => ({
    text: labelText(l.name, l.dir),
    dir: l.dir,
    mid: l.tier === 1,
  }));
  if (tags.length === 0 && opts.showStyle && card.style) tags.push({ text: STYLE_TEXT[card.style], dir: 0, mid: false });
  return { tags, more: labels.length > FLOOR_MAX };
}

export function relatedPosts(card: UserCard, shown: Label[] = []): number[] {
  if (card.related) return card.related.filter((pid) => !shown.some((l) => l.evidence.includes(pid)));
  if (shown.length) return [];
  const lone = (card.cardOnly ?? card.labels)
    .filter((l) => l.tier === 1 && !l.disputed && l.evidence.length === 1)
    .flatMap((l) => l.evidence)
    .filter((pid) => !card.declared.includes(pid));
  return [...new Set(lone)].slice(0, MAX_CARD_POSTS);
}

export function cardStatus(card: UserCard | undefined, showMid: boolean): "查无此人" | "初来乍到" | "扑朔迷离" | "有迹可循" | null {
  if (!card) return "查无此人";
  if (floorLabels(card, showMid).length > 0) return null;
  if (card.declared.length || relatedPosts(card).length) return "有迹可循";
  return card.activity.replies < UNSETTLED_REPLIES ? "初来乍到" : "扑朔迷离";
}

/**
 * One line per hot reply: rebuts or backs the OP, whom it sides with, or 申请中译中 when unsure. None while the hot
 * reply has not reached quorum.
 */
export function hotLine(r: HotReply, titleHasClaim: boolean | null): string | null {
  if (!r.seen) return null;
  if (r.image_only) return "纯图，跳过";
  if (!r.classified) return "还在看";
  const parts: string[] = [];
  if (titleHasClaim && r.toward_op) parts.push(r.toward_op === "disagree" ? "反驳楼主" : "附和楼主");
  if (r.side) parts.push(r.side.dir > 0 ? `向着 ${r.side.name}` : `黑 ${r.side.name}`);
  return parts.length ? parts.join("，") : "申请中译中";
}

/** On one page, fewer identified people, or one author holding a larger share of the replies, is too thin to count. */
const BAR_MIN_IDENTIFIED = 10;
const BAR_MAX_AUTHOR_SHARE = 0.3;

/** People per label on a page; `dir` 0 is a style tag, whose `name` is its text. */
interface HeadcountRow {
  name: string;
  dir: 1 | -1 | 0;
  n: number;
}

export type Headcount =
  | { ok: true; rows: HeadcountRow[]; identified: number; people: number }
  | { ok: false; why: string; identified: number; people: number };

/**
 * Counts people, not floors or likes: each person once per shown label, a style only for people without one.
 * `floors` is how many replies each named poster has on this page; `anonymous` replies count toward the total that
 * each poster's share is measured against.
 */
export function headcount(
  people: { card: UserCard | undefined; floors: number }[],
  anonymous: number,
  opts: { showMid: boolean; showStyle: boolean },
): Headcount {
  const counts = new Map<string, HeadcountRow>();
  let identified = 0;
  for (const { card } of people) {
    const shown: Omit<HeadcountRow, "n">[] = card ? floorLabels(card, opts.showMid).map((l) => ({ name: l.name, dir: l.dir })) : [];
    if (shown.length === 0 && card?.style && opts.showStyle) shown.push({ name: STYLE_TEXT[card.style], dir: 0 });
    if (shown.length) identified++;
    for (const r of shown) {
      const key = `${r.dir}\u0000${r.name}`;
      counts.set(key, { ...r, n: (counts.get(key)?.n ?? 0) + 1 });
    }
  }
  const floors = people.reduce((n, p) => n + p.floors, anonymous);
  const top = Math.max(0, ...people.map((p) => p.floors));
  const base = { identified, people: people.length };
  if (identified < BAR_MIN_IDENTIFIED) return { ok: false, why: `查出成分的不到 ${BAR_MIN_IDENTIFIED} 人`, ...base };
  if (top > floors * BAR_MAX_AUTHOR_SHARE) return { ok: false, why: `一个人发了本页超过 ${BAR_MAX_AUTHOR_SHARE * 100}% 的回帖`, ...base };
  return { ok: true, rows: [...counts.values()].sort((a, b) => b.n - a.n || a.name.localeCompare(b.name)), ...base };
}

/**
 * The bar's lines: 黑, then 粉, then styles. When some label on a line is held by two or more people and more than
 * BAR_SINGLES_MAX are held by one person each, those are folded, so a page's 风向 is not buried under one-off opinions.
 */
export function barSides(rows: HeadcountRow[]): { dir: 1 | -1 | 0; shown: HeadcountRow[]; folded: HeadcountRow[] }[] {
  return ([-1, 1, 0] as const).flatMap((dir) => {
    const mine = rows.filter((r) => r.dir === dir);
    const many = mine.filter((r) => r.n > 1);
    if (mine.length === 0) return [];
    const singles = mine.filter((r) => r.n === 1);
    return [many.length && singles.length > BAR_SINGLES_MAX ? { dir, shown: many, folded: singles } : { dir, shown: mine, folded: [] }];
  });
}

export const daysAgo = (unixSeconds: number, now = Date.now()): number => Math.floor((now / 1000 - unixSeconds) / 86400);
