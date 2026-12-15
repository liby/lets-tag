export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  node.className = className;
  node.append(...children);
  return node;
}

export function button(text: string, action: () => void, className = "text-action") {
  const node = el("button", className, text);
  node.onclick = action;
  return node;
}

export function link(text: string, href: string) {
  const node = el("a", "", text);
  node.href = href;
  node.target = "_blank";
  node.rel = "noopener";
  return node;
}

export const postUrl = (pid: number) => `https://ngabbs.com/read.php?pid=${pid}`;
