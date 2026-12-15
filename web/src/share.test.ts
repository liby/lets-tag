import jsQR from "jsqr";
import { expect, it, onTestFinished, vi } from "vitest";
import html from "../dist/index.html?raw";
import type { CloudView } from "./cloud/cloud.ts";
import { fakeMeasure } from "./cloud/fake-measure.ts";
import { groupWords } from "./cloud/groups.ts";
import { sheet, type Row } from "./share-image.ts";
import { site } from "./config.ts";
import { shareDialog } from "./share.ts";

function cloud(words: CloudView["words"]) {
  const groups = groupWords(words);
  return { words, groups, selected: -1, get active() { return groups[this.selected] ?? null; }, brush: Promise.resolve("serif") };
}

async function openPreview(uid: number, view = cloud([]), rows: Row[] = [{ text: "有迹可循" }], name = "纸鸢七号", unverified = false) {
  const template = document.createElement("template");
  template.innerHTML = html;
  const header = template.content.querySelector("header")!;
  const can = header.querySelector("img")!;
  document.body.append(header);
  const share = document.createElement("div");
  const open = document.createElement("button");
  share.append(open);
  open.onclick = shareDialog(open, uid, name, unverified, rows, view);
  document.body.append(share);
  const preview = share.querySelector("canvas")!;
  const { width } = preview;
  let pixels: Uint8ClampedArray;
  const drawn: { text: string; px: number; x: number; y: number; width: number }[] = [];
  let bottom = 0;
  const ctx = {
    font: "",
    measureText(text: string) {
      const m = fakeMeasure(text, " " + this.font + " ");
      return { width: m.left + m.right, actualBoundingBoxLeft: m.left, actualBoundingBoxRight: m.right,
        actualBoundingBoxAscent: m.ascent, actualBoundingBoxDescent: m.descent };
    },
    fillText(text: string, x: number, y: number, maxWidth?: number) {
      expect(maxWidth).toBeUndefined();
      drawn.push({ text, x, y, px: parseFloat(this.font.match(/[\d.]+px/)![0]), width: this.measureText(text).width });
    },
    drawImage: vi.fn(),
    fillRect(x: number, y: number, w: number, h: number) {
      if (w === width) {
        bottom = 0;
        drawn.length = 0;
        pixels = new Uint8ClampedArray(width * h * 4).fill(255);
        return;
      }
      bottom = Math.max(bottom, y + h);
      for (let i = y; i < y + h; i++) {
        for (let j = x; j < x + w; j++) {
          const p = (i * width + j) * 4;
          pixels.fill(0, p, p + 3);
        }
      }
    },
  };
  const contexts = vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() =>
    new Proxy({ ...ctx }, { get: (t, k) => t[k as keyof typeof t] ?? (() => {}) }) as never);
  vi.stubGlobal("Path2D", class {});
  Object.assign(document, { fonts: { load: async () => [] } });
  const pending: { bottom: number; url: string; size: number; left: number; finish: () => void }[] = [];
  vi.spyOn(preview, "toBlob").mockImplementation((done) => {
    const qr = jsQR(pixels, width, preview.height);
    const size = qr ? qr.location.bottomLeftCorner.y - qr.location.topLeftCorner.y : 0;
    const url = qr?.data ?? "";
    const left = qr?.location.topLeftCorner.x ?? 0;
    pending.push({ bottom, url, size, left, finish: () => done(new Blob([url], { type: "image/png" })) });
  });
  const copy = vi.spyOn(navigator.clipboard, "write").mockResolvedValue();
  onTestFinished(() => {
    contexts.mockRestore();
    copy.mockRestore();
    share.remove();
    header.remove();
    vi.unstubAllGlobals();
  });
  open.click();
  const dialog = share.querySelector("dialog")!;
  await vi.waitFor(() => expect(pending).toHaveLength(1));
  return { dialog, open, pending, ctx, can, copy, preview, drawn };
}

it("closes the preview only when a press starts and ends on the backdrop", async () => {
  const { dialog, open } = await openPreview(81000000001);
  vi.spyOn(dialog, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 100, 200, 200));
  const padding = 105, backdrop = 50;
  function press(start: number, end: number) {
    dialog.dispatchEvent(new PointerEvent("pointerdown", { clientX: start, clientY: 150 }));
    dialog.dispatchEvent(new MouseEvent("click", { clientX: end, clientY: 150 }));
  }
  press(padding, padding);
  expect(dialog.open).toBe(true);
  press(padding, backdrop);
  expect(dialog.open).toBe(true);
  press(backdrop, padding);
  expect(dialog.open).toBe(true);
  press(backdrop, backdrop);
  expect(dialog.open).toBe(false);
  expect(document.activeElement).toBe(open);
});

it.for([810000000012, Number.MAX_SAFE_INTEGER])("encodes the result URL for UID %s", async (uid) => {
  const { pending } = await openPreview(uid);
  expect(pending[0]!.url).toBe(site + "?uid=" + uid);
});

it("copies only the current image after replacing the QR code with the can", async () => {
  const { dialog, pending, ctx, can, copy } = await openPreview(81000000001);
  expect(pending[0]!.url).toBe(site + "?uid=81000000001");
  expect(ctx.drawImage).not.toHaveBeenCalled();
  dialog.querySelector("input")!.click();
  expect(ctx.drawImage.mock.calls[0]?.[0]).toMatchObject({
    src: can.src, width: can.naturalWidth, height: can.naturalHeight,
  });
  const button = [...dialog.querySelectorAll("button")].find((b) => b.firstElementChild?.textContent === "复制图片")!;
  pending[0]!.finish();
  expect(button.disabled).toBe(true);
  pending[1]!.finish();
  button.click();
  const item = copy.mock.calls[0]![0][0]!;
  expect(item.types).toEqual(["image/png"]);
  const png = await item.getType("image/png");
  expect(await png.text()).toBe("");
});

it("confirms a copy in place for two seconds and clears feedback on redraw", async () => {
  const { dialog, pending } = await openPreview(81000000001);
  pending[0]!.finish();
  vi.useFakeTimers();
  onTestFinished(() => { vi.useRealTimers(); });
  const buttons = dialog.querySelectorAll<HTMLButtonElement>(".actions button");
  expect([...buttons].map((b) => b.className)).toEqual(["text-action", "primary"]);
  const copy = buttons[1]!;
  const status = dialog.querySelector('[role="status"]')!;
  copy.click();
  await vi.advanceTimersByTimeAsync(1999);
  expect(dialog.querySelector(".done span:last-child")?.textContent).toBe("已复制");
  expect(status.textContent).toContain("已复制");
  vi.advanceTimersByTime(1);
  expect(copy.matches(".done")).toBe(false);
  copy.click();
  await vi.advanceTimersByTimeAsync(0);
  dialog.querySelector("input")!.click();
  expect(dialog.querySelector(".done")).toBeNull();
  expect(status.textContent).toBe("");
});

it("offers saving as the primary action when PNG copying is unsupported", async () => {
  vi.stubGlobal("ClipboardItem", class { static supports(type: string) { return type !== "image/png"; } });
  const { dialog, pending } = await openPreview(81000000001);
  pending[0]!.finish();
  const buttons = dialog.querySelectorAll<HTMLButtonElement>(".actions button:not([hidden])");
  expect([...buttons].map((b) => b.className)).toEqual(["primary"]);
  const download = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  onTestFinished(() => { download.mockRestore(); });
  buttons[0]!.click();
  await vi.waitFor(() => expect(dialog.querySelector(".done span:last-child")?.textContent).toBe("已保存"));
  expect(download).toHaveBeenCalledOnce();
  expect(dialog.querySelector('[role="status"]')?.textContent).toContain("已开始下载");
});

const label: Row = { text: "北岸队粉", seal: "实锤" };
const word = (text: string, n = 2, kind: "game" | "lead" | "tail" = "game") => ({ text, n, kind, posts: [] });

it("opens on the current group and reserves the tallest preview across edits", async () => {
  const view = cloud([...Array.from("青风海浪", (s) => word(s)), word("落日", 1)]);
  view.selected = 1;
  const { dialog, open, preview, pending, drawn } = await openPreview(81000000001, view, [label]);
  const choices = [...dialog.querySelectorAll<HTMLButtonElement>(".choices button")];
  expect(choices.map((b) => b.textContent)).toEqual(["张口就来", "一笔带过", "只晒成分"]);
  expect(drawn.some((d) => d.text === "落日")).toBe(true);
  const frame = preview.parentElement!.style;
  const ratio = frame.aspectRatio;
  const short = preview.height;
  choices[0]!.click();
  await vi.waitFor(() => expect(pending).toHaveLength(2));
  expect(preview.height).toBeGreaterThan(short);
  expect(ratio).toBe("1080 / " + preview.height);
  choices[0]!.click();
  choices[2]!.click();
  await Promise.resolve();
  expect(drawn.some((d) => d.text === "张口就来")).toBe(false);
  pending[1]!.finish();
  expect(dialog.querySelector<HTMLButtonElement>(".actions button")!.disabled).toBe(true);
  dialog.querySelector("input")!.click();
  expect(frame.aspectRatio).toBe(ratio);
  dialog.close();
  view.selected = -1;
  open.click();
  dialog.close();
  open.click();
  await vi.waitFor(() => expect(pending).toHaveLength(5));
  expect(choices[2]!.getAttribute("aria-pressed")).toBe("true");
  expect(pending.at(-1)!.url).toBe(site + "?uid=81000000001");
});

it("defaults to the first group without labels and keeps five readable phrases and their counts", async () => {
  const view = cloud(Array.from("春夏秋冬风雪", (s, i) => word(s.repeat(20), 99999 - i, i % 2 ? "tail" : "lead")));
  const { dialog, drawn, preview } = await openPreview(81000000001, view);
  const choices = [...dialog.querySelectorAll<HTMLButtonElement>(".choices button")];
  expect(choices.map((b) => b.textContent)).toEqual(["发言词云", "招牌语录"]);
  expect(choices[0]!.getAttribute("aria-pressed")).toBe("true");
  choices[1]!.click();
  const quotes = drawn.filter((d) => d.text.includes("…"));
  expect(quotes).toHaveLength(5);
  expect(quotes[0]!.text.endsWith("……")).toBe(true);
  expect(quotes[1]!.text.startsWith("……")).toBe(true);
  expect(quotes[0]!.px).toBe(40);
  expect(drawn.filter((d) => d.text.endsWith("条回复")).map((d) => d.text)).toEqual(
    ["99999 条回复", "99998 条回复", "99997 条回复", "99996 条回复", "99995 条回复"]);
  expect(preview.getAttribute("aria-label")).toContain("招牌语录");
});

it("wraps long names and keeps the stance and the bottom of the slot when shortening labels", async () => {
  const name = "云".repeat(16) + "👍🏽" + "云".repeat(20);
  const rows: Row[] = [{ text: "桥".repeat(20) + "黑", seal: "疑似" }, { text: "T1粉", seal: "实锤" }, label, label];
  const { dialog, drawn, ctx, pending } = await openPreview(81000000001, cloud([]), rows, name, true);
  expect(dialog.querySelector<HTMLElement>(".choices")!.hidden).toBe(true);
  const lines = drawn.filter((d) => d.text.includes("云"));
  expect(lines.map((d) => d.text).join("")).toBe(name);
  expect(lines.some((d) => d.text.includes("👍🏽"))).toBe(true);
  expect(lines.every((d) => d.px === 56 && d.width <= 936)).toBe(true);
  expect(drawn.find((d) => d.text === "昵称未核验")?.px).toBe(40);
  expect(drawn.find((d) => d.text.startsWith("桥"))).toMatchObject({ px: 40, text: expect.stringMatching(/…黑$/) });
  const team = drawn.find((d) => d.text === "T1")!;
  expect(drawn.find((d) => d.text === "粉")?.x).toBeCloseTo(team.x + team.width + team.px / 8);
  expect(drawn.filter((d) => d.text === label.text)).toHaveLength(1);
  dialog.querySelector("input")!.click();
  const [, , , , , , y, , height] = ctx.drawImage.mock.calls[0]!;
  expect(height).toBe(152);
  expect(y + height).toBe(pending[0]!.bottom);
});

it("keeps the name clear of the QR code when the verification note needs another line", async () => {
  const { drawn, pending } = await openPreview(81000000001, cloud([]), [label], "x".repeat(20), true);
  const line = drawn.find((d) => d.text.startsWith("x"))!;
  expect(pending[0]!.left - (line.x + line.width)).toBeGreaterThanOrEqual(48);
});

it("gives a status and a single label the same scannable space below a group", async () => {
  const view = cloud([word("晚风")]);
  view.selected = 0;
  const status = await openPreview(81000000001, view);
  const single = await openPreview(81000000001, view, [label]);
  expect(status.pending[0]!.size).toBeGreaterThan(0);
  expect(single.pending[0]!.size).toBe(status.pending[0]!.size);
});

it("fits three wide words on separate lines without compressing them", async () => {
  const view = cloud(Array.from("春夏秋", (s) => word(s.repeat(25))));
  const { drawn } = await openPreview(81000000001, view);
  const lines = drawn.filter((d) => d.text.endsWith("…"));
  expect(new Set(lines.map((d) => d.y)).size).toBe(3);
  expect(lines.every((d) => d.px >= 40 && d.width <= 936)).toBe(true);
});

it("fits a readable prefix of the ranking in the same box for sparse and crowded clouds", async () => {
  const { preview } = await openPreview(81000000001);
  const ctx = preview.getContext("2d")!;
  const heights = new Set<number>();
  for (const [count, length] of [[4, 1], [25, 2], [24, 24]] as const) {
    const view = cloud(Array.from({ length: count }, (_, i) => word(String.fromCodePoint(0x4e00 + i).repeat(length))));
    const plan = sheet(ctx, "青柠", false, [label], view, view.groups[0]!);
    heights.add(plan.height);
    const { boxes, words, scale, x, y, left, top } = (await plan.prepare("serif"))!;
    if (length < 24) expect(boxes).toHaveLength(Math.min(24, count));
    else {
      expect(boxes.length).toBeGreaterThan(1);
      expect(words[0]!.text).toMatch(/…$/);
    }
    for (const [rank, b] of boxes.entries()) {
      expect(b.index).toBe(rank);
      expect(b.px).toBeGreaterThanOrEqual(40);
      const px = b.px * scale;
      expect(px).toBeGreaterThanOrEqual(40);
      expect(px).toBeLessThanOrEqual(180);
      const cos = Math.abs(Math.cos(b.angle)), sin = Math.abs(Math.sin(b.angle));
      const rx = b.rx - b.margin, ry = b.ry - b.margin;
      expect(Math.abs(x + (b.x - left) * scale - 540) + (rx * cos + ry * sin) * scale).toBeLessThanOrEqual(468.001);
      expect(Math.abs(y + (b.y - top) * scale - 260) + (rx * sin + ry * cos) * scale).toBeLessThanOrEqual(260.001);
    }
  }
  expect(heights.size).toBe(1);
});
