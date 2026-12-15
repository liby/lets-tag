const BAND_COVER = 0.26;
const BAND_BOX = "M1 4.4Q100 -3.7 199 3.1L198 21.3Q100 21.3 0 24Z";
const n = (v: number) => +v.toFixed(2);

export function svgUrl(path: string, width: number, height: number) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${n(width)} ${n(height)}" preserveAspectRatio="none"><path d="${path}"/></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function applyStrokes(root: HTMLElement) {
  const style = root.style;
  style.setProperty("--band", svgUrl(BAND_BOX, 200, 24));
  style.setProperty("--band-cover", String(BAND_COVER));
  const ctx = document.createElement("canvas").getContext("2d")!;
  ctx.font = `700 100px ${getComputedStyle(root).fontFamily}`;
  const m = ctx.measureText("国");
  const em = (v: number) => `${n(v / 100)}em`;
  style.setProperty("--ink-under", em(m.fontBoundingBoxDescent - m.actualBoundingBoxDescent));
  style.setProperty("--ink-h", em(m.actualBoundingBoxAscent + m.actualBoundingBoxDescent));
}
