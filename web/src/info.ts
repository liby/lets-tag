import { el } from "./ui.ts";

const OPEN_MS = 120, CLOSE_MS = 250;

export function info(button: HTMLButtonElement, id: string) {
  const note = el("div", "info-pop");
  note.id = id;
  note.tabIndex = 0;
  button.setAttribute("aria-describedby", id);
  note.setAttribute("role", "note");
  button.setAttribute("aria-controls", note.id);
  button.setAttribute("aria-expanded", "false");
  const native = "showPopover" in HTMLElement.prototype;
  let timer: number;
  let pinned = false;

  function collapsed() {
    clearTimeout(timer);
    pinned = false;
    button.setAttribute("aria-expanded", "false");
    window.removeEventListener("scroll", close);
    window.removeEventListener("popstate", close);
  }

  function close() {
    clearTimeout(timer);
    if (native) note.hidePopover();
    else {
      note.hidden = true;
      collapsed();
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    }
  }

  function outside(event: PointerEvent) {
    const path = event.composedPath();
    if (!path.includes(button) && !path.includes(note)) close();
  }

  function escape(event: KeyboardEvent) {
    if (event.key === "Escape") close();
  }

  function open() {
    clearTimeout(timer);
    if (!button.isConnected) return;
    if (native) note.showPopover();
    else {
      note.hidden = false;
      document.addEventListener("pointerdown", outside);
      document.addEventListener("keydown", escape);
    }
    const rect = button.getBoundingClientRect();
    const below = rect.top < note.offsetHeight + 12;
    note.style.top = below ? rect.bottom + "px" : "auto";
    note.style.bottom = below ? "auto" : innerHeight - rect.top + "px";
    const left = Math.max(12, Math.min(rect.left, innerWidth - note.offsetWidth - 12));
    note.style.left = left + "px";
    note.style.transformOrigin = `${rect.left + rect.width / 2 - left}px ${below ? "top" : "bottom"}`;
    button.setAttribute("aria-expanded", "true");
    window.addEventListener("scroll", close, { once: true });
    window.addEventListener("popstate", close, { once: true });
  }

  if (native) {
    note.popover = "auto";
    button.popoverTargetElement = note;
    note.addEventListener("beforetoggle", (event) => {
      if ((event as ToggleEvent).newState === "closed") collapsed();
    });
  } else note.hidden = true;

  button.onclick = (event) => {
    event.preventDefault();
    if (pinned) return close();
    open();
    pinned = true;
  };
  const inNote = (target: EventTarget | null) => target instanceof Node && note.contains(target);
  button.onfocus = (event) => {
    if (!inNote(event.relatedTarget) && button.matches(":focus-visible")) open();
  };
  for (const node of [button, note]) {
    node.addEventListener("focusout", (event) => {
      const next = (event as FocusEvent).relatedTarget;
      if (!pinned && next !== button && !inNote(next)) close();
    });
    node.onpointerenter = (e) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(timer);
      if (node === button) timer = window.setTimeout(open, OPEN_MS);
    };
    node.onpointerleave = (e) => {
      if (e.pointerType !== "mouse") return;
      clearTimeout(timer);
      if (!pinned && !button.matches(":focus-visible") && !note.contains(document.activeElement)) {
        timer = window.setTimeout(close, CLOSE_MS);
      }
    };
  }
  return note;
}
