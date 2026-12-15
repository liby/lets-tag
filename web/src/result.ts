import { cardStatus, labelText, visibleLabels, type UsersResponse } from "@lets-tag/shared";
import { info } from "./info.ts";
import { el, link, postUrl } from "./ui.ts";

export interface Person {
  uid: number;
  confirmed?: string;
  pasted?: string;
}

function postLinks(pids: number[], title: string) {
  return pids.map((pid, index) => {
    const anchor = link(String(index + 1), postUrl(pid));
    anchor.setAttribute("aria-label", title + " " + (index + 1));
    return anchor;
  });
}

export function renderResult(target: HTMLElement, person: Person, { users }: UsersResponse, switcher?: HTMLElement) {
  const { uid, confirmed, pasted } = person;
  const { names, card } = users[uid] ?? {};
  const verified = confirmed || names?.current;
  const name = verified || pasted;
  const display = name && !verified ? name + "（昵称未核验）" : name;
  const title = el("h2", "who");
  const identity = el("div", "identity", title, el("span", "uid", "UID：" + uid));
  target.replaceChildren(identity);
  if (name) {
    const marker = el("span", "marker", name);
    if (names?.former.length) {
      const trigger = el("button", "", marker);
      const note = info(trigger, "former-names");
      note.textContent = "曾用名：" + names.former.join("、");
      title.append(trigger);
      target.append(note);
    } else title.append(marker);
    if (!verified) title.append(el("small", "", "昵称未核验"));
  } else title.textContent = card ? "暂无昵称" : cardStatus(undefined, true)!;

  if (switcher) target.append(switcher);
  if (!card && name) target.append(el("p", "status", cardStatus(undefined, true)!));
  if (card) {
    const labels = visibleLabels(card, true);
    const stamps = el("section", "panel");
    for (const { name, dir, tier, evidence } of labels) {
      const text = labelText(name, dir);
      const seal = tier === 2 ? "实锤" : "疑似";
      const row = el("div", "stamp", el("b", "", text), el("span", tier === 2 ? "seal" : "seal mid", seal));
      if (evidence.length) row.append(el("div", "floors", "证据：", ...postLinks(evidence, text + "，证据")));
      stamps.append(row);
    }
    if (!labels.length) {
      const text = cardStatus(card, true)!;
      stamps.append(el("p", "status", text));
    }
    target.append(stamps);
  }
  return { name: display || "" };
}
