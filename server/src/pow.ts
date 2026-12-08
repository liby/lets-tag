import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { leadingZeroBits, type InstallChallenge } from "@lets-tag/shared";

const CHALLENGE_TTL_SEC = 10 * 60;

function sign(secret: string, purpose: string, body: string): string {
  return createHmac("sha256", secret).update(`${purpose}:${body}`).digest("base64url");
}

export function sameSig(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A stateless challenge `<expires>.<difficulty>.<random>.<hmac>`; the server keeps nothing until it is redeemed. */
export function issueChallenge(secret: string, difficulty: number, nowSec: number): InstallChallenge {
  const body = `${nowSec + CHALLENGE_TTL_SEC}.${difficulty}.${randomBytes(12).toString("base64url")}`;
  return { challenge: `${body}.${sign(secret, "challenge", body)}`, difficulty };
}

type ChallengeCheck = { ok: true; expiresAt: number } | { ok: false; reason: "malformed" | "signature" | "expired" | "work" };

/** Checks the signature, expiry and that sha256(challenge + nonce) has the difficulty the challenge was issued with. */
export function verifyChallenge(secret: string, challenge: string, nonce: string, nowSec: number): ChallengeCheck {
  const parts = challenge.split(".");
  if (parts.length !== 4) return { ok: false, reason: "malformed" };
  const [expires, difficulty, random, sig] = parts as [string, string, string, string];
  const expiresAt = Number(expires), bits = Number(difficulty);
  if (!Number.isInteger(expiresAt) || !Number.isInteger(bits) || !random) return { ok: false, reason: "malformed" };
  if (!sameSig(sig, sign(secret, "challenge", `${expires}.${difficulty}.${random}`))) return { ok: false, reason: "signature" };
  if (expiresAt < nowSec) return { ok: false, reason: "expired" };
  if (leadingZeroBits(createHash("sha256").update(challenge + nonce).digest()) < bits) return { ok: false, reason: "work" };
  return { ok: true, expiresAt };
}

/** Install token `<id>.<hmac>`: unrelated to any NGA account, verified without a database lookup. */
export function issueToken(secret: string): { token: string; install: string } {
  const install = randomBytes(16).toString("base64url");
  return { token: `${install}.${sign(secret, "token", install)}`, install };
}

export function verifyToken(secret: string, token: string): string | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const install = token.slice(0, dot);
  return sameSig(token.slice(dot + 1), sign(secret, "token", install)) ? install : null;
}
