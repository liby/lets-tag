import type { Excerpt, Mark } from "./types.ts";

export function matchWord(excerpts: Excerpt[], word: number) {
  let excerpt: Excerpt | undefined;
  let count = 0;
  for (const { text, marks } of excerpts) {
    const hits = marks.filter(([, , index]) => index === word);
    if (hits.length) excerpt ??= { text, marks: hits };
    count += hits.length;
  }
  return { excerpt, count };
}

export const STOP = /[。？！?!；]/;
const COMMA = /[，,]/;
const ALNUM = /[a-z0-9]/i;
const isLow = (s: string, i: number) => /[\uDC00-\uDFFF]/.test(s.charAt(i));

export function clip(text: string, marks: Mark[], limit: number): [number, number] {
  if (text.length <= limit) return [0, text.length];
  const [s, e] = marks[0]!;
  let start = Math.max(0, s - Math.floor(limit * 0.4));
  for (let i = s - 1; start > 0 && i >= start; i--) {
    if (STOP.test(text[i]!) || COMMA.test(text[i]!)) {
      start = i + 1;
      break;
    }
  }
  let end = Math.min(text.length, Math.max(e, start + limit));
  const tail = text.slice(e, end + 4);
  const stop = tail.search(STOP);
  if (stop >= 0) end = e + stop + 1;
  else if (end < text.length) {
    const comma = tail.search(COMMA);
    if (comma >= 0) end = e + comma;
  }
  while (start > 0 && ALNUM.test(text[start]!) && ALNUM.test(text[start - 1]!)) start--;
  while (end < text.length && ALNUM.test(text[end - 1]!) && ALNUM.test(text[end]!)) end++;
  if (isLow(text, start)) start--;
  if (isLow(text, end)) end++;
  return [start, end];
}
