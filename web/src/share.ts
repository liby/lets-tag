import type { CloudView } from "./cloud/cloud.ts";
import type { Group } from "./cloud/groups.ts";
import { site } from "./config.ts";
import { IMAGE_WIDTH, sheet, type Row } from "./share-image.ts";
import { button, el } from "./ui.ts";

const SHARE_LABELS = 3;
const SHARE_SUCCESS_MS = 2000;
const CHECK = '<svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m2 8 4 4 8-8"/></svg>';

export function shareDialog(open: HTMLButtonElement, uid: number, name: string, unverified: boolean, labels: Row[], view: CloudView) {
  const rows = labels.slice(0, SHARE_LABELS);
  const lines = rows.map(({ text, seal }) => seal ? `${text} · ${seal}` : text);
  const options: (Group | null)[] = [...view.groups];
  const hasLabels = !!rows[0]!.seal;
  if (hasLabels || !options.length) options.push(null);
  const choices = el("div", "lt-groups choices");
  choices.hidden = options.length < 2;
  choices.setAttribute("role", "group");
  choices.setAttribute("aria-label", "图片上半部分");
  const buttons = choices.hidden ? [] : options.map((g, i) => button(g?.name ?? "只晒成分", () => redraw(i), ""));
  choices.append(...buttons);
  const include = el("input");
  include.type = "checkbox";
  const message = el("p", "notice");
  message.setAttribute("role", "status");
  let image: File;
  function action(label: string, success: string, run: (file: File) => Promise<string | undefined>, style: string) {
    const done = el("span", "", success);
    done.insertAdjacentHTML("afterbegin", CHECK);
    let timer: number;
    const node = button("", async () => {
      const file = image;
      node.classList.remove("done");
      message.replaceChildren();
      const result = await run(file);
      if (!result || node.disabled || file !== image) return;
      message.replaceChildren(el("span", "announcement", result));
      node.classList.add("done");
      clearTimeout(timer);
      timer = window.setTimeout(() => node.classList.remove("done"), SHARE_SUCCESS_MS);
    }, style);
    node.append(el("span", "", label), done);
    return node;
  }
  const copy = action("复制图片", "已复制", async (file) => {
    try {
      await navigator.clipboard.write([new ClipboardItem({ "image/png": file })]);
      return "图片已复制。";
    } catch {
      if (!copy.disabled && file === image) message.textContent = "复制失败，请点「保存图片」。";
    }
  }, "primary");
  copy.hidden = typeof navigator.clipboard?.write !== "function" || typeof ClipboardItem !== "function"
    || ClipboardItem.supports?.("image/png") === false;
  const preview = el("canvas");
  preview.width = IMAGE_WIDTH;
  const frame = el("div", "preview", preview);
  // WebKit crops the header SVG at its 34px layout size instead of its intrinsic size.
  const icon = new Image();
  icon.src = document.querySelector<HTMLImageElement>("header img")!.src;
  let can: HTMLImageElement | undefined;
  preview.setAttribute("role", "img");
  const save = action("保存图片", "已保存", async (file) => {
    const ios = /iPhone|iPad|iPod/.test(navigator.userAgent)
      || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const data = { files: [file] };
    if (ios && navigator.canShare?.(data)) {
      try {
        await navigator.share(data);
        return "图片已保存。";
      } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") return;
      }
    }
    const download = el("a");
    download.download = file.name;
    download.href = URL.createObjectURL(file);
    download.click();
    setTimeout(() => URL.revokeObjectURL(download.href));
    return "图片已开始下载。";
  }, copy.hidden ? "primary" : "text-action");
  let sheets: ReturnType<typeof sheet>[];
  let brush: string;
  let selected: number;
  let revision = 0;
  async function redraw(index: number) {
    const id = ++revision;
    selected = index;
    buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(i === index)));
    message.replaceChildren();
    save.classList.remove("done");
    copy.classList.remove("done");
    save.disabled = copy.disabled = true;
    const checked = include.checked;
    const current = sheets[index]!;
    preview.height = current.height;
    const layout = current.prepare(brush);
    const art = layout && await layout;
    if (id !== revision) return;
    const upper = current.draw(brush, art, checked ? site + "?uid=" + uid : "", can);
    preview.setAttribute("aria-label", [name, unverified && "昵称未核验", upper, ...lines, "红叉区成分表 · 仅供娱乐",
      checked ? "扫码可查看 TA 的查询结果" : "图片不含二维码"].filter(Boolean).join("\n"));
    preview.toBlob((blob) => {
      if (id !== revision) return;
      if (!blob) {
        message.textContent = "图片生成失败，请重新打开预览。";
        return;
      }
      image = new File([blob], "lets-tag.png", { type: "image/png" });
      save.disabled = copy.disabled = false;
    });
  }
  const dialog = el("dialog");
  dialog.setAttribute("aria-label", "分享预览");
  const close = button("×", () => dialog.close(), "icon");
  close.setAttribute("aria-label", "关闭分享预览");
  dialog.append(el("div", "dialog-title", "分享预览", close), frame, choices,
    el("label", "", include, "附上结果页二维码"), el("div", "actions", save, copy), message);
  include.onchange = () => redraw(selected);
  if ("closedBy" in HTMLDialogElement.prototype) dialog.closedBy = "any";
  else {
    let startedOutside = false;
    function onBackdrop(event: MouseEvent) {
      if (event.target !== dialog) return false;
      const rect = dialog.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX >= rect.right
        || event.clientY < rect.top || event.clientY >= rect.bottom;
    }
    dialog.onpointerdown = (event) => { startedOutside = onBackdrop(event); };
    dialog.onclick = (event) => {
      if (startedOutside && onBackdrop(event)) dialog.close();
    };
  }
  dialog.onclose = () => open.focus();
  open.after(dialog);
  return async () => {
    const id = ++revision;
    const ctx = preview.getContext("2d")!;
    sheets = options.map((g) => sheet(ctx, name, unverified, rows, view, g));
    frame.style.aspectRatio = `${IMAGE_WIDTH} / ${Math.max(...sheets.map((s) => s.height))}`;
    selected = options.indexOf(view.active ?? (hasLabels ? null : options[0]!));
    preview.height = sheets[selected]!.height;
    include.checked = true;
    for (const b of buttons) b.disabled = true;
    const rect = open.getBoundingClientRect();
    dialog.showModal();
    dialog.style.transformOrigin = `${rect.left + rect.width / 2 - dialog.offsetLeft}px ${rect.top + rect.height / 2 - dialog.offsetTop}px`;
    save.disabled = copy.disabled = include.disabled = true;
    const [family, [decoded]] = await Promise.all([view.brush, Promise.allSettled([
      icon.decode(),
      document.fonts.load("700 44px LTRound", "Let's Tag"),
      document.fonts.load("38px LTBrush", "实锤疑似"),
    ])]);
    if (id !== revision) return;
    brush = family;
    can = decoded.status === "fulfilled" ? icon : undefined;
    for (const b of buttons) b.disabled = false;
    include.disabled = false;
    void redraw(selected);
  };
}
