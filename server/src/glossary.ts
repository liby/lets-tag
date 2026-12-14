import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface Entity {
  name: string;
  desc: string;
  /** The listed team this one was renamed into (SN → WBG). */
  successor?: string;
}

/** A lowercased surface form; `entity: null` is a context-only term (fan group, phrase, emoticon). */
export interface Form {
  form: string;
  entity: string | null;
  term: string;
  needs_context: boolean;
  gloss: string;
}

export interface GlossaryData {
  version: string;
  entities: Record<string, Entity>;
  forms: Form[];
  /** Everyday two-character words with 处 (到处, 处理), which never carry the slur suffix. */
  chu_words: string[];
}

interface Hit {
  form: Form;
  spans: [number, number][];
}

export interface Candidate {
  key: string;
  name: string;
}

export interface GlossaryEntry {
  词: string;
  含义: string;
}

const MAX_CANDIDATES = 4;
const MAX_GLOSSARY = 14;
/** 「处」 or 「出」 after a name, or 「处」 after one character of it (盗处, 虎处), calls that person or team 畜生. */
const SLUR_SUFFIXES = ["处", "出"];
const SLUR_SUFFIX_GLOSS = "名字或名字里的一个字后加「处」「出」谐音「畜」，骂对象是畜生；称呼：侮辱。也可能是普通用法（出装、出局、这人能处），看上下文";

const GLOSSARY_PATH = join(import.meta.dirname, "..", "..", "glossary", "glossary.json");

export function loadGlossaryData(path = GLOSSARY_PATH): GlossaryData {
  return JSON.parse(readFileSync(path, "utf8")) as GlossaryData;
}

type Matcher = { form: Form; find: (text: string) => [number, number][] };

function matcher(form: Form): Matcher {
  const s = form.form;
  if (/^[a-z0-9 ]+$/.test(s)) {
    // Latin IDs are written both joined and spaced ("theshy" / "the shy"); short ones only as written,
    // so "ig" does not match "i g". Word boundaries keep "wei" out of "weibo".
    const bare = s.replace(/ /g, "");
    const body = bare.length >= 4 ? [...bare].join(" ?") : s.replace(/ /g, " ?");
    const re = new RegExp(`(?<![a-z0-9])${body}(?![a-z0-9])`, "g");
    return { form, find: (text) => [...text.matchAll(re)].map((m) => [m.index, m.index + m[0].length]) };
  }
  return {
    form,
    find: (text) => {
      const out: [number, number][] = [];
      for (let i = text.indexOf(s); i >= 0; i = text.indexOf(s, i + s.length)) out.push([i, i + s.length]);
      return out;
    },
  };
}

export class Glossary {
  readonly version: string;
  readonly entities: Record<string, Entity>;
  private matchers: Matcher[];
  /** Chinese characters of the forms naming an entity, any of which can stand for the name before 处. */
  private nameChars: Set<string>;
  private chuWords: Set<string>;

  constructor(data: GlossaryData) {
    this.version = data.version;
    this.entities = data.entities;
    // Longest first, so a long form claims its span before a shorter form inside it ("bigwei" before "wei").
    this.matchers = [...data.forms].sort((a, b) => b.form.length - a.form.length).map(matcher);
    this.nameChars = new Set(data.forms.flatMap((f) => (f.entity ? f.form.match(/\p{Script=Han}/gu) ?? [] : [])));
    this.chuWords = new Set(data.chu_words);
  }

  /** Every form found in `text`, in order of first appearance; each matched span is masked so shorter forms can't reuse it. */
  findRaw(text: string): Hit[] {
    let masked = text.toLowerCase();
    const hits: Hit[] = [];
    for (const m of this.matchers) {
      const spans = m.find(masked);
      if (spans.length === 0) continue;
      hits.push({ form: m.form, spans });
      for (const [a, b] of spans) masked = masked.slice(0, a) + "\0".repeat(b - a) + masked.slice(b);
    }
    return hits.sort((a, b) => a.spans[0]![0] - b.spans[0]![0]);
  }

  /** Entities named in `text` by at least one form that is not also an everyday word. */
  private named(hits: Hit[]): Set<string> {
    return new Set(hits.filter((h) => h.form.entity && !h.form.needs_context).map((h) => h.form.entity!));
  }

  /** A `needs_context` form counts only when the same entity is also named another way in the same texts. */
  find(text: string): Hit[] {
    const hits = this.findRaw(text);
    const named = this.named(hits);
    return hits.filter((h) => (h.form.entity ? named.has(h.form.entity) : !h.form.needs_context));
  }

  /**
   * Up to MAX_CANDIDATES entities to ask stance about. The title's are kept first when there are more, since the thread is about
   * them; the list stays in reading order, the reply's own mentions first, then the title's, then the quote's.
   */
  candidates(title: string, own: string, quote: string | null): Candidate[] {
    const named = this.named(this.findRaw([title, own, quote ?? ""].join("\n")));
    const keysIn = (text: string) => this.findRaw(text).flatMap((h) => (h.form.entity && named.has(h.form.entity) && this.entities[h.form.entity] ? [h.form.entity] : []));
    const ordered = [...new Set([...keysIn(own), ...keysIn(title), ...keysIn(quote ?? "")])];
    const kept = new Set([...new Set([...keysIn(title), ...ordered])].slice(0, MAX_CANDIDATES));
    return ordered.filter((key) => kept.has(key)).map((key) => ({ key, name: this.entities[key]!.name }));
  }

  /**
   * Glossary entries hit by the title, the reply and the quote, for the model's context. Each entry names the form
   * as written, since forms of one term can differ in tone (左手 is 中性, 胎手 侮辱).
   */
  glossaryFor(title: string, own: string, quote: string | null): GlossaryEntry[] {
    const text = [title, own, quote ?? ""].join("\n");
    const lower = text.toLowerCase();
    const out: GlossaryEntry[] = [];
    const seen = new Set<string>();
    const add = (词: string, 含义: string) => {
      if (seen.has(`${词}\u0000${含义}`)) return;
      seen.add(`${词}\u0000${含义}`);
      out.push({ 词, 含义 });
    };
    const suffixAt = new Set<number>(); // positions of a 处/出 already read as following a whole name
    for (const { form: f } of this.find(text)) {
      add(f.form === f.term.toLowerCase() ? f.term : f.form, f.gloss);
      if (!f.entity) continue;
      for (const suffix of SLUR_SUFFIXES) {
        for (let i = lower.indexOf(f.form + suffix); i >= 0; i = lower.indexOf(f.form + suffix, i + 1)) {
          suffixAt.add(i + f.form.length);
          add(f.term + suffix, SLUR_SUFFIX_GLOSS);
        }
      }
    }
    for (const m of lower.matchAll(/(\p{Script=Han})处(\p{Script=Han})?/gu)) {
      const [, ch, next] = m;
      if (suffixAt.has(m.index + 1) || !this.nameChars.has(ch!) || this.chuWords.has(`${ch}处`) || (next && this.chuWords.has(`处${next}`))) continue;
      add(`${ch}处`, SLUR_SUFFIX_GLOSS);
    }
    return out.slice(0, MAX_GLOSSARY);
  }

  describe(key: string): string {
    return this.entities[key]?.desc ?? key;
  }

  /** The key of the team as it is called now: a renamed team's successor, otherwise `key` itself. */
  teamOf(key: string): string {
    let k = key;
    for (let next = this.entities[k]?.successor; next && next !== key; next = this.entities[k]?.successor) k = next;
    return k;
  }
}
