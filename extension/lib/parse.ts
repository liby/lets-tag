import { IMAGE_TEXT, PICTURE_URL_MAX, PICTURES_MAX, type Quoted } from "@lets-tag/shared";

interface ParsedContent {
  own_text: string;
  quoted: Quoted | null;
  image_only: boolean;
  images: string[];
}

/**
 * Plain text of rendered NGA post HTML: line breaks kept, emoticons as `[s:ac:哭笑]`, pictures as `[图片]`; and each
 * picture's address in order, from `src` or, for a picture not yet scrolled into view, `data-srclazy`. Only the DOM is
 * read: nothing is fetched.
 */
function textOf(root: Node): { text: string; images: string[] } {
  let out = "";
  const images: string[] = [];
  const walk = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      out += node.nodeValue ?? "";
      return;
    }
    if (!(node instanceof Element)) return;
    const tag = node.tagName.toLowerCase();
    if (tag === "br") {
      out += "\n";
      return;
    }
    if (tag === "script" || tag === "style") return;
    if (tag === "img") {
      // NGA's copy-protection hook is not content. Its `src` is about:blank like every picture not yet scrolled into
      // view, so only its handler tells the two apart.
      if (node.getAttribute("onerror")?.includes("copyChk")) return;
      const smile = [...node.classList].find((c) => c.startsWith("smile_"));
      if (smile) {
        out += `[s:${smile.slice("smile_".length)}:${node.getAttribute("alt") ?? ""}]`;
        return;
      }
      out += IMAGE_TEXT;
      const src = node.getAttribute("src");
      const url = (src && src !== "about:blank" ? src : node.getAttribute("data-srclazy")) ?? "";
      // An address the server would refuse fails the whole upload, and an inline picture is no address, so both go as
      // unknown; past the cap the pictures stay unknown by count.
      if (images.length < PICTURES_MAX) images.push(url.length <= PICTURE_URL_MAX && isWebAddress(url) ? url : "");
      return;
    }
    node.childNodes.forEach(walk);
  };
  walk(root);
  const text = out
    .replace(/[ \t ]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return { text, images };
}

/** Whether `url` names a picture on the web, read as the page reads it (case, surrounding spaces). */
function isWebAddress(url: string): boolean {
  try {
    return ["http:", "https:"].includes(new URL(url, document.baseURI).protocol);
  } catch {
    return false;
  }
}

/** `t` cut to `max` characters, keeping the addresses of the pictures left in it. */
function cut(t: { text: string; images: string[] }, max: number): { text: string; images: string[] } {
  const text = t.text.slice(0, max);
  return { text, images: t.images.slice(0, text.split(IMAGE_TEXT).length - 1) };
}

/** Pictures and nothing else to read: emoticons are not words. */
const imageOnly = (text: string) => text.includes(IMAGE_TEXT) && text.replaceAll(IMAGE_TEXT, "").replace(/\[s:[^\]]*\]/g, "").trim() === "";

/**
 * What NGA's hot reply box (热点回复) shows of a reply: its own words without the quote, then a 「…… [原帖]」 link that
 * NGA adds whether or not anything was cut.
 */
export function hotText(box: Element): { text: string; image_only: boolean } {
  const text = parseContent(box).own_text.replace(/……\s*\[原帖\]$/, "").trim();
  return { text, image_only: imageOnly(text) };
}

const numberParam = (href: string | null, names: string[]): number | null => {
  if (!href) return null;
  for (const name of names) {
    const m = href.match(new RegExp(`[?&]${name}=(\\d+)`));
    if (m) return Number(m[1]);
  }
  return null;
};

/** The floor and author that the links in a quote or Reply-to line point at; `pidParams` in order of preference. */
function refOf(el: Element, pidParams: string[]): { pid: number | null; uid: number | null } {
  const hrefs = [...el.querySelectorAll("a")].map((a) => a.getAttribute("href"));
  const first = (names: string[]) => hrefs.map((href) => numberParam(href, names)).find((v) => v !== null) ?? null;
  return { pid: first(pidParams), uid: first(["uid"]) };
}

/**
 * Splits a rendered post into the author's own words and the quoted floor.
 * Quotes render as `div.quote` (header: open-link `+`, fast-view `R`, `by [name]`, date); replies
 * can also start with a linked Reply-to line followed by plain text quotations.
 */
export function parseContent(content: Element): ParsedContent {
  const clone = content.cloneNode(true) as Element;
  let quoted: Quoted | null = null;

  for (const quote of [...clone.querySelectorAll("div.quote")]) {
    if (!quoted) {
      const { pid, uid } = refOf(quote, ["topid", "pid"]);
      for (const el of quote.querySelectorAll("a.block_txt, a.userlink, span.xtxt")) el.remove();
      const t = textOf(quote);
      const q = cut({ text: t.text.replace(/^by\s*/, "").trim(), images: t.images }, 1000);
      quoted = { pid, uid, text: q.text, images: q.images };
    }
    quote.remove();
  }

  for (const b of [...clone.querySelectorAll("b")]) {
    if (!/^\s*Reply to\b/.test(b.textContent ?? "")) continue;
    if (!quoted) {
      const ref = refOf(b, ["pid", "topid"]);
      if (ref.pid !== null || ref.uid !== null) quoted = { ...ref, text: "", images: [] };
    }
    b.remove();
  }

  // An unwrapped reply header ends at the first break. Never take a link from the body.
  if (/^\s*Reply to\b/.test(clone.textContent ?? "")) {
    const header = document.createElement("div");
    while (clone.firstChild && clone.firstChild.nodeName !== "BR") header.append(clone.firstChild);
    const ref = refOf(header, ["pid", "topid"]);
    if (ref.pid === null && ref.uid === null) clone.prepend(...header.childNodes);
    else quoted ??= { ...ref, text: "", images: [] };
  }

  // Move marked lines with their pictures, leaving interleaved responses in order.
  const passage = document.createElement("div");
  let start = true;
  let citing = false;
  for (const node of [...clone.childNodes]) {
    if (start && node instanceof Text) {
      const marker = node.data.match(/^\s*>[^\S\r\n]+/);
      if (marker) {
        citing = true;
        node.deleteData(0, marker[0].length);
      }
    }
    if (citing) passage.append(node);
    start = node.nodeName === "BR";
    if (start) citing = false;
  }
  if (passage.hasChildNodes() && !quoted?.text) {
    quoted = { pid: null, uid: null, ...quoted, ...cut(textOf(passage), 1000) };
  }

  const own = cut(textOf(clone), 5000);
  return { own_text: own.text, quoted, image_only: imageOnly(own.text), images: own.images };
}
