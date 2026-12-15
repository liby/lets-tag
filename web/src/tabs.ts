import { info } from "./info.ts";
import { tabInk } from "./strokes.ts";
import { el, holdScroll } from "./ui.ts";

export interface Section {
  key: "cloud" | "labels" | "posts";
  title: string;
  panel: HTMLElement;
  help: string[];
}

export function resultTabs(target: HTMLElement, sections: Section[], share: HTMLElement) {
  const button = el("button", "icon info", "i");
  const note = info(button, "result-info");
  const list = el("div", "tabs");
  list.setAttribute("role", "tablist");
  list.setAttribute("aria-label", "查询结果");
  const bar = el("div", "tabbar", list, button);
  const panels = el("div", "panels");
  target.append(bar, note, panels, share);
  const ink = new ResizeObserver((entries) => {
    for (const { target, contentRect } of entries) {
      if (contentRect.width) (target as HTMLElement).style.setProperty("--tab-ink", tabInk(contentRect.width));
    }
  });
  const tabs = sections.map(({ key, title, panel, help }) => {
    const tab = el("button", "", title);
    tab.id = "tab-" + key;
    tab.setAttribute("role", "tab");
    panel.id ||= "panel-" + key;
    panel.tabIndex = 0;
    tab.setAttribute("aria-controls", panel.id);
    panel.setAttribute("aria-labelledby", tab.id);
    list.append(tab);
    ink.observe(tab);
    panels.append(panel);
    const item = { key, tab, panel, title, help };
    tab.onclick = () => activate(item);
    return item;
  });

  let pending: typeof tabs[number] | undefined;
  function activate(item: typeof tabs[number]) {
    if (pending) {
      pending = item;
      return;
    }
    if (!item.panel.hidden) return;
    pending = item;
    const update = () => {
      const next = pending!;
      pending = undefined;
      if (!next.tab.isConnected) return;
      holdScroll();
      select(next, true);
    };
    if (document.startViewTransition && matchMedia("(prefers-reduced-motion: no-preference)").matches) {
      document.startViewTransition(update);
    } else update();
  }

  function select(active: typeof tabs[number], updateUrl = false) {
    list.hidden = tabs.length < 2;
    for (const item of tabs) {
      const selected = item === active;
      item.tab.setAttribute("aria-selected", String(selected));
      item.tab.tabIndex = selected ? 0 : -1;
      item.panel.hidden = !selected;
      if (list.hidden) item.panel.removeAttribute("role");
      else item.panel.setAttribute("role", "tabpanel");
    }
    button.setAttribute("aria-label", active.title + "说明");
    note.replaceChildren(...active.help.map((line) => el("p", "", line)));
    if (updateUrl) {
      const url = new URL(location.href);
      if (active.key === "cloud") url.searchParams.delete("tab");
      else url.searchParams.set("tab", active.key);
      history.replaceState(history.state, "", url);
    }
  }

  list.onkeydown = (event) => {
    const at = tabs.findIndex(({ tab }) => tab === event.target);
    const next = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    const item = tabs[(next + tabs.length) % tabs.length]!;
    item.tab.focus({ preventScroll: true });
    activate(item);
  };
  const start = new URLSearchParams(location.search).get("tab");
  select(tabs.find(({ key }) => key === start) ?? tabs[0]!);

  return function dropCloud() {
    const cloud = tabs.shift()!;
    const focused = list.contains(document.activeElement) || cloud.panel.contains(document.activeElement);
    cloud.tab.remove();
    cloud.panel.remove();
    const current = tabs.find(({ panel }) => !panel.hidden) ?? tabs[0]!;
    select(current);
    if (focused) (list.hidden ? current.panel : current.tab).focus();
  };
}
