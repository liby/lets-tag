import { readFile, writeFile } from "node:fs/promises";
import subsetFont from "subset-font";
import { STYLE_TEXT } from "@lets-tag/shared";

const source = import.meta.resolve("@expo-google-fonts/ma-shan-zheng/400Regular/MaShanZheng_400Regular.ttf");
const font = await readFile(new URL(source));
const glyphs = "实锤疑似" + Object.values(STYLE_TEXT).join("");
const seals = await subsetFont(font, glyphs, { targetFormat: "woff2" });
const round = await readFile("public/fonts/LTRound.woff2");

await writeFile("src/brand.css", `
@font-face {
  font-family: LTRound;
  src: url(data:font/woff2;base64,${round.toString("base64")}) format("woff2");
  font-weight: 700;
  font-display: block;
}
@font-face {
  font-family: LTBrush;
  src: url(data:font/woff2;base64,${seals.toString("base64")}) format("woff2");
  font-display: block;
}
`);
