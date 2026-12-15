/*!
 * Portions adapted from Project Nayuki's QR Code generator library (TypeScript).
 * Copyright (c) Project Nayuki. (MIT License)
 * https://www.nayuki.io/page/qr-code-generator-library
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy of
 * this software and associated documentation files (the "Software"), to deal in
 * the Software without restriction, including without limitation the rights to
 * use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
 * the Software, and to permit persons to whom the Software is furnished to do so,
 * subject to the following conditions:
 * - The above copyright notice and this permission notice shall be included in
 *   all copies or substantial portions of the Software.
 * - The Software is provided "as is", without warranty of any kind, express or
 *   implied, including but not limited to the warranties of merchantability,
 *   fitness for a particular purpose and noninfringement. In no event shall the
 *   authors or copyright holders be liable for any claim, damages or other
 *   liability, whether in an action of contract, tort or otherwise, arising from,
 *   out of or in connection with the Software or the use or other dealings in the
 *   Software.
 */

// QR version 4-M in byte mode fits every result URL in two equal data blocks.
const SIZE = 33;
const DATA_BYTES = 64, BLOCKS = 2, EC_BYTES = 18;
const ALIGN = 26;

function mul(x: number, y: number) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((y >>> i) & 1) * x;
  }
  return z;
}

function divisor(degree: number) {
  const result = new Array<number>(degree).fill(0);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = mul(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = mul(root, 2);
  }
  return result;
}

function remainder(data: number[], div: number[]) {
  const result = new Array<number>(div.length).fill(0);
  for (const b of data) {
    const factor = b ^ result.shift()!;
    result.push(0);
    div.forEach((coef, i) => (result[i]! ^= mul(coef, factor)));
  }
  return result;
}

function codewords(text: string) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > DATA_BYTES - 2) throw new RangeError("QR text too long");
  // The mode and terminator are four bits each, with an eight-bit length.
  const data = [0x40 | bytes.length >> 4];
  let high = bytes.length << 4;
  for (const byte of bytes) {
    data.push((high & 0xf0) | byte >> 4);
    high = byte << 4;
  }
  data.push(high & 0xf0);
  for (let pad = 0xec; data.length < DATA_BYTES; pad ^= 0xec ^ 0x11) data.push(pad);
  const per = DATA_BYTES / BLOCKS, div = divisor(EC_BYTES);
  const blocks = Array.from({ length: BLOCKS }, (_, i) => data.slice(i * per, (i + 1) * per));
  const ecc = blocks.map((block) => remainder(block, div));
  const out: number[] = [];
  for (let i = 0; i < per; i++) blocks.forEach((block) => out.push(block[i]!));
  for (let i = 0; i < EC_BYTES; i++) ecc.forEach((block) => out.push(block[i]!));
  return out;
}

const MASKS: ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => x * y % 2 + x * y % 3 === 0,
  (x, y) => (x * y % 2 + x * y % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + x * y % 3) % 2 === 0,
];

function penalty(m: boolean[][]) {
  let score = 0;
  for (let i = 0; i < SIZE; i++) {
    for (const line of [m[i]!, m.map((row) => row[i]!)]) {
      const bits = line.map(Number).join("");
      for (const [run] of bits.matchAll(/0{5,}|1{5,}/g)) score += run.length - 2;
      // Count overlapping finder patterns, including the light border outside the symbol.
      const padded = "0000" + bits + "0000";
      for (const { index } of padded.matchAll(/(?=1011101)/g)) {
        if (padded.startsWith("0000", index - 4) || padded.startsWith("0000", index + 7)) score += 40;
      }
    }
  }
  for (let y = 0; y < SIZE - 1; y++) {
    for (let x = 0; x < SIZE - 1; x++) {
      const c = m[y]![x];
      if (c === m[y]![x + 1] && c === m[y + 1]![x] && c === m[y + 1]![x + 1]) score += 3;
    }
  }
  const dark = m.flat().filter(Boolean).length;
  score += Math.floor(Math.abs(dark * 20 - SIZE * SIZE * 10) / (SIZE * SIZE)) * 10;
  return score;
}

/** Returns rows of modules, true for dark, without the quiet zone. */
export function qrModules(text: string): boolean[][] {
  const grid = () => Array.from({ length: SIZE }, () => new Array<boolean>(SIZE).fill(false));
  const base = grid(), fixed = grid();
  const setFixed = (target: boolean[][]) => (x: number, y: number, dark: boolean) => {
    target[y]![x] = dark;
    fixed[y]![x] = true;
  };
  const set = setFixed(base);
  for (let i = 0; i < SIZE; i++) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [SIZE - 4, 3], [3, SIZE - 4]] as const) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < SIZE && y >= 0 && y < SIZE) set(x, y, d !== 2 && d !== 4);
      }
    }
  }
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) set(ALIGN + dx, ALIGN + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
  const format = (mask: number, target: boolean[][]) => {
    // Level M is 00 in the format bits.
    let rem = mask;
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
    const bits = (mask << 10 | rem) ^ 0x5412;
    const bit = (i: number) => ((bits >>> i) & 1) === 1;
    const put = setFixed(target);
    for (let i = 0; i <= 5; i++) put(8, i, bit(i));
    put(8, 7, bit(6));
    put(8, 8, bit(7));
    put(7, 8, bit(8));
    for (let i = 9; i < 15; i++) put(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) put(SIZE - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) put(8, SIZE - 15 + i, bit(i));
    put(8, SIZE - 8, true);
  };
  format(0, base);
  const data = codewords(text);
  let i = 0;
  for (let right = SIZE - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < SIZE; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? SIZE - 1 - vert : vert;
        if (!fixed[y]![x] && i < data.length * 8) {
          base[y]![x] = ((data[i >>> 3]! >>> (7 - (i & 7))) & 1) === 1;
          i++;
        }
      }
    }
  }
  let best: boolean[][] = base, bestScore = Infinity;
  MASKS.forEach((mask, index) => {
    const m = base.map((row, y) => row.map((dark, x) => !fixed[y]![x] && mask(x, y) ? !dark : dark));
    format(index, m);
    const score = penalty(m);
    if (score < bestScore) [best, bestScore] = [m, score];
  });
  return best;
}
