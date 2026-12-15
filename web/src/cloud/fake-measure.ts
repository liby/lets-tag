import type { Measure } from "./layout.ts";

export const fakeMeasure: Measure = (text, font) => {
  const px = Number(/ ([\d.]+)px /.exec(font)![1]);
  const latin = /^[\x20-\x7e]+$/.test(text);
  const width = [...text].length * px * (latin ? 0.62 : 0.96);
  return { left: width / 2, right: width / 2, ascent: px * (latin ? 0.72 : 0.84), descent: px * (latin ? 0.02 : 0.1) };
};
