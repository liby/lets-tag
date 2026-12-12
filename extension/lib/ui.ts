import STYLE from "./ui.css?inline";
import { SHADOW_MODE } from "./config.ts";
import { barSides, type FloorTags, type Headcount } from "./view.ts";

export type Child = Node | string | null | false | undefined;

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | ((e: Event) => void)> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === "function") el.addEventListener(k.replace(/^on/, ""), v);
    else el.setAttribute(k, v);
  }
  for (const c of children) if (c) el.append(c);
  return el;
}

export const OFFLINE = "皮城女警掉线了，等会儿再试。";

export function shadowHost(tag: "span" | "div"): { host: HTMLElement; root: ShadowRoot } {
  const host = document.createElement(tag);
  host.dataset.letsTag = "";
  const root = host.attachShadow({ mode: SHADOW_MODE });
  root.append(h("style", {}, STYLE));
  return { host, root };
}

/** A box that folds open (height) or fades in when `enter` is set; see ui.css. */
export const motion = (kind: "fold" | "fade", enter: boolean, ...children: Child[]) =>
  h("div", { class: enter ? `${kind} enter` : kind }, ...children);

/** Plays `box`'s leaving transition, then removes `host`, unless the box was taken back meanwhile. */
async function leave(host: Element, box: Element): Promise<void> {
  box.setAttribute("data-leaving", "");
  await Promise.allSettled(box.getAnimations({ subtree: true }).map((a) => a.finished));
  if (box.hasAttribute("data-leaving")) host.remove();
}

/** A host to show: its key, its content, and how a new host is put into the page. */
export type HostItem<K> = [key: K, content: HTMLElement, place: (host: HTMLElement) => void];

/**
 * Hosts on the page keyed by what they stand for, so a redraw touches only what changed: a host whose content renders
 * the same is left alone, a changed one gets the new content in place, a new one eases in (except on the first render,
 * so a page does not open with every row sliding in), and a missing one eases out.
 */
export function keyedHosts<K>(kind: "fold" | "fade") {
  const placed = new Map<K, { host: HTMLElement; box: HTMLElement; html: string }>();
  let animate = false;
  return {
    render(items: HostItem<K>[]): void {
      const keys = new Set(items.map(([k]) => k));
      for (const [k, p] of placed) {
        if (keys.has(k) || p.box.hasAttribute("data-leaving")) continue;
        void leave(p.host, p.box).then(() => {
          if (!p.host.isConnected && placed.get(k) === p) placed.delete(k);
        });
      }
      for (const [k, content, place] of items) {
        const html = content.outerHTML;
        const p = placed.get(k);
        if (p) {
          p.box.removeAttribute("data-leaving");
          if (p.html !== html) p.box.replaceChildren(content);
          p.html = html;
          continue;
        }
        const { host, root } = shadowHost("div");
        const box = motion(kind, animate, content);
        root.append(box);
        place(host);
        placed.set(k, { host, box, html });
      }
      animate = true;
    },
    /** Removes every host at once. */
    clear(): void {
      placed.forEach((p) => p.host.remove());
      placed.clear();
    },
  };
}

/** One line in the poster's 级别/威望 block; `status` stands in when there is no tag, so every floor says something without hovering. */
export function renderTags(floor: FloorTags, note: string | undefined, status: string | null): HTMLElement {
  if (note) return h("div", {}, h("span", { class: "row-k" }, "小本本: "), h("span", { class: "row-v tag" }, `✎ ${note.length > 12 ? `${note.slice(0, 12)}…` : note}`));
  const value = h("span", { class: "row-v" });
  floor.tags.forEach((t, i) => value.append(i ? " · " : "", h("span", { class: `tag${t.mid ? " mid" : ""}` }, t.mid ? `${t.text}?` : t.text)));
  if (floor.more) value.append(" ", h("span", { class: "more" }, "⋮"));
  if (floor.tags.length === 0) value.append(status ?? "");
  return h("div", {}, h("span", { class: "row-k" }, "成分: "), value);
}

export const fmtTime = (unix: number) => {
  const d = new Date(unix * 1000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

const SIDE_NAMES = { [-1]: "黑", 1: "粉", 0: "风格" } as const;

export function renderBar(opts: {
  count: Headcount;
  anonymous: number;
}): HTMLElement {
  const { count, anonymous } = opts;
  const line = h("div", { class: "line" }, h("span", { class: "title" }, "本页成分"), h("span", { class: "dim" }, `${count.people} 人回帖，${count.identified} 人有标签`));
  if (!count.ok) line.append(h("span", { class: "dim" }, `${count.why}，暂不统计`));
  if (anonymous) line.append(h("span", { class: "dim" }, `未计入 ${anonymous} 条匿名回复`));
  const bar = h("div", { class: "bar" }, line);
  if (count.ok) {
    const sides = h("div", { class: "sides" });
    bar.append(sides);
    for (const { dir, shown, folded } of barSides(count.rows)) {
      sides.append(
        h(
          "div",
          { class: "side" },
          h("span", { class: "dim" }, SIDE_NAMES[dir]),
          h(
            "span",
            {},
            shown.map((r) => `${r.name} ${r.n} 人`).join("、"),
            folded.length > 0 && " ",
            folded.length > 0 && h("span", { class: "dim", "data-tip": `还有 ${folded.length} 个各 1 人：${folded.map((r) => r.name).join("、")}` }, "⋮"),
          ),
        ),
      );
    }
  }
  return bar;
}

export function hotSwitch(heading: Element, toggle: () => void) {
  const { host, root } = shadowHost("span");
  const button = h("button", { class: "hot-toggle", onclick: toggle });
  const status = h("span", { class: "hot-status", role: "status" });
  root.append(button, status);
  heading.append(host);
  return {
    render(visible: boolean, open: boolean, message: string | null) {
      host.style.display = visible ? "" : "none";
      button.textContent = open ? "收起风向" : "查看风向";
      status.textContent = message;
    },
    remove: () => host.remove(),
  };
}

/** The line under one of NGA's hot reply bubbles. */
export function renderHotLine(line: string): HTMLElement {
  return h("div", { class: "hotline" }, `风向：${line}`);
}
