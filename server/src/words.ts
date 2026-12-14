import { createHash } from "node:crypto";
import { EXCERPT_MAX, IMAGE_TEXT, type UserWords } from "@lets-tag/shared";
import lists from "../../glossary/words.json" with { type: "json" };
import { Glossary, type GlossaryData } from "./glossary.ts";

export type Word = Pick<UserWords["words"][number], "text" | "kind">;
export type Vocabulary = ReturnType<typeof vocabulary>;

// Older uploads can still have a reply header and > lines in own_text.
function plain(own: string): string {
  return own
    .replace(/^Reply to \+[^\n]*/, "")
    .replace(/^[^\S\r\n]*>[^\S\r\n]+.*$/gm, "")
    .replaceAll(IMAGE_TEXT, " ")
    .trim();
}

export function vocabulary(data: GlossaryData) {
  const forms = data.forms.filter((f) => f.entity).flatMap((f) =>
    f.form === "lz" ? [{ ...f, needs_context: true }, { ...f, form: "longzhu", term: "Longzhu" }] : [f],
  );
  const kinds = new Map<string, Word["kind"]>();
  for (const kind of Object.keys(lists) as (keyof typeof lists)[]) {
    for (const term of lists[kind].split(" ")) {
      const form = term.toLowerCase();
      kinds.set(form, kind);
      forms.push({ form, term, entity: null, needs_context: false, gloss: "" });
    }
  }
  const glossary = new Glossary({ ...data, forms });
  function hits(text: string): { word: Word; spans: [number, number][] }[] {
    // Lowercasing İ expands it to two UTF-16 units and shifts later marks.
    return glossary.find(text.replaceAll("İ", "i")).map(({ form: f, spans }) => ({
      word: { text: f.form === f.term.toLowerCase() ? f.term : f.form, kind: f.entity ? "name" : kinds.get(f.form)! },
      spans,
    }));
  }
  const entries = forms.map((f) => [f.form, f.term, f.entity, f.needs_context, kinds.get(f.form)]);
  return {
    version: createHash("sha256").update(JSON.stringify(entries)).digest("hex").slice(0, 12),
    extract(own: string): Word[] | null {
      const text = plain(own);
      return text ? hits(text).map((hit) => hit.word) : null;
    },
    excerpts(own: string, wordIndex: ReadonlyMap<string, number>) {
      const text = plain(own);
      const spans = hits(text)
        .flatMap(({ word, spans }) => spans.map(([i, j]) => [i, j, wordIndex.get(word.text)!] as const))
        .sort(([a], [b]) => a - b);
      return windows(text, spans);
    },
  };
}

function windows(text: string, spans: (readonly [number, number, number])[]) {
  const result: UserWords["posts"][number]["excerpts"] = [];
  let previousEnd = 0;
  for (let first = 0; first < spans.length;) {
    const firstStart = spans[first]![0];
    let next = first + 1;
    while (next < spans.length && spans[next]![1] - firstStart <= EXCERPT_MAX) next++;
    const lastEnd = spans[next - 1]![1];
    const centered = Math.floor((firstStart + lastEnd - EXCERPT_MAX) / 2);
    let start = Math.max(previousEnd, Math.min(text.length - EXCERPT_MAX, centered));
    let end = Math.min(start + EXCERPT_MAX, spans[next]?.[0] ?? text.length);
    if (/[\uDC00-\uDFFF]/.test(text.charAt(start))) start++;
    if (/[\uDC00-\uDFFF]/.test(text.charAt(end))) end--;
    result.push({
      text: text.slice(start, end),
      marks: spans.slice(first, next).map(([i, j, word]) => [i - start, j - start, word]),
    });
    previousEnd = end;
    first = next;
  }
  return result;
}
