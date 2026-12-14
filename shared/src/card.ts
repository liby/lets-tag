import { MAX_CARD_POSTS, type Label, type UserCard } from "./api.ts";

/** Below this many replies a person has no settled record yet. */
const UNSETTLED_REPLIES = 8;

export const visibleLabels = (card: UserCard, showMid: boolean): Label[] =>
  (card.cardOnly ?? card.labels)
    .filter((l) => !l.disputed && (l.tier === 2 || showMid))
    .sort((a, b) => b.tier - a.tier || b.n - a.n || b.dir - a.dir || a.name.localeCompare(b.name, "en"));

export const floorLabels = (card: UserCard, showMid: boolean) =>
  card.cardOnly ? [] : visibleLabels(card, showMid).filter((l) => l.tier === 2 || l.n > 1);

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
