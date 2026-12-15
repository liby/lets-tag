import { readFile, writeFile } from "node:fs/promises";
import subsetFont from "subset-font";
import { STYLE_TEXT } from "@lets-tag/shared";
import glossary from "../glossary/glossary.json" with { type: "json" };
import lists from "../glossary/words.json" with { type: "json" };
import { KINDS } from "./src/cloud/demo.ts";
import { PATTERN_GAP, SHARE_STAMP } from "./src/cloud/groups.ts";

const source = import.meta.resolve("@expo-google-fonts/ma-shan-zheng/400Regular/MaShanZheng_400Regular.ttf");
const font = await readFile(new URL(source));
const glyphs = "实锤疑似" + Object.values(STYLE_TEXT).join("");
const seals = await subsetFont(font, glyphs, { targetFormat: "woff2" });
const names = glossary.forms.filter((f) => f.entity).map((f) => f.form + f.term);
const vocabulary = [...names, ...Object.values(lists), ...Object.keys(KINDS), PATTERN_GAP, SHARE_STAMP].join("");
const brush = await subsetFont(font, vocabulary, { targetFormat: "woff2" });
await writeFile("src/brush.woff2", brush);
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
