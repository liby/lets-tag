export function leadingZeroBits(bytes: Uint8Array): number {
  let bits = 0;
  for (const b of bytes) {
    if (b === 0) {
      bits += 8;
      continue;
    }
    return bits + Math.clz32(b) - 24;
  }
  return bits;
}

export async function solvePow(challenge: string, difficulty: number): Promise<string> {
  const enc = new TextEncoder();
  for (let n = 0; ; n++) {
    const nonce = n.toString(36);
    const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(challenge + nonce)));
    if (leadingZeroBits(hash) >= difficulty) return nonce;
  }
}
