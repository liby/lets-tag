const BAND_COVER = 0.26;
const BAND_BOX = "M1 4.4Q100 -3.7 199 3.1L198 21.3Q100 21.3 0 24Z";
const TAB_INK_H = 8, INK_PAD = 6, INK_FLOAT = 1.5, INK_END = 1.8, INK_MID = 2.6;
const n = (v: number) => +v.toFixed(2);

export function band(x: number, y: number, w: number, h: number) {
  const thickness = h * BAND_COVER + 1;
  const bottom = y + h, top = bottom + 0.75 - thickness;
  return `M${n(x - 1)} ${n(top + 0.2 * thickness)}Q${n(x + w / 2)} ${n(top - 0.17 * thickness)} ${n(x + w + 1)} ${n(top + 0.14 * thickness)}`
    + `L${n(x + w)} ${n(bottom + 0.5)}Q${n(x + w / 2)} ${n(bottom + 0.5)} ${n(x - 2)} ${n(bottom + 1.5)}Z`;
}

export function svgUrl(path: string, width: number, height: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" preserveAspectRatio="none"><path d="${path}"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function tabInk(width: number) {
  const w = width + 2 * INK_PAD;
  const left = INK_PAD - 2, right = w - left;
  const y = TAB_INK_H - 1 - INK_FLOAT - INK_MID / 2;
  const steps = 24;
  const points = Array.from({ length: steps + 1 }, (_, i) => {
    const t = i / steps;
    // The pressure peaks 30% of the way across the tab.
    const h = INK_END + (INK_MID - INK_END) * Math.sin(Math.PI * t ** 0.576);
    return { x: left + (right - left) * t, radius: h / 2 };
  });
  const edge = (side: -1 | 1) => {
    let path = "";
    for (let i = 1; i < steps; i++) {
      const j = side < 0 ? i : steps - i;
      const a = points[j]!, b = points[j - side]!;
      path += `Q${n(a.x)} ${n(y + side * a.radius)} ${n((a.x + b.x) / 2)} ${n(y + side * (a.radius + b.radius) / 2)}`;
    }
    return path;
  };
  const top = n(y - INK_END / 2), bottom = n(y + INK_END / 2);
  const cap = INK_END * 2 / 3;
  const path = `M${left} ${top}${edge(-1)}L${n(right)} ${top}C${n(right + cap)} ${top} ${n(right + cap)} ${bottom} ${n(right)} ${bottom}`
    + `${edge(1)}L${left} ${bottom}C${n(left - cap)} ${bottom} ${n(left - cap)} ${top} ${left} ${top}Z`;
  return svgUrl(path, w, TAB_INK_H);
}

export function applyStrokes(root: HTMLElement) {
  const style = root.style;
  style.setProperty("--band", svgUrl(BAND_BOX, 200, 24));
  style.setProperty("--band-cover", String(BAND_COVER));
  style.setProperty("--ink-pad", INK_PAD + "px");
  style.setProperty("--tab-ink-h", TAB_INK_H + "px");
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = `700 100px ${getComputedStyle(root).fontFamily}`;
  const m = ctx.measureText("国");
  const em = (v: number) => `${n(v / 100)}em`;
  style.setProperty("--ink-under", em(m.fontBoundingBoxDescent - m.actualBoundingBoxDescent));
  style.setProperty("--ink-h", em(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent));
  style.setProperty("--ink-box", em(m.fontBoundingBoxAscent + m.fontBoundingBoxDescent));
}
