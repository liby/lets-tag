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

export function formatDate(unix: number, now = new Date()): string {
  const d = new Date(unix * 1000);
  const year = d.getFullYear() === now.getFullYear() ? "" : `${d.getFullYear()} 年 `;
  return `${year}${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export const postUrl = (pid: number) => `https://ngabbs.com/read.php?pid=${pid}`;

let heldScroll = 0;
export function holdScroll() {
  heldScroll = Math.max(0, scrollY);
  document.documentElement.style.minHeight = heldScroll ? `calc(100vh + ${heldScroll}px)` : "";
}

window.addEventListener("scroll", () => {
  if (heldScroll && scrollY < heldScroll) holdScroll();
});
