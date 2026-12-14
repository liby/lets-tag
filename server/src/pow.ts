import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { leadingZeroBits, type InstallChallenge, type ReadTokenResponse } from "@lets-tag/shared";

export const READ_POW_DIFFICULTY = 16;
const READ_TOKEN_DAYS = 30;
const CHALLENGE_TTL_SEC = 10 * 60;
export type ChallengePurpose = "challenge" | "read-challenge";

function sign(secret: string, purpose: string, body: string): string {
  return createHmac("sha256", secret).update(`${purpose}:${body}`).digest("base64url");
}

export function sameSig(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** A stateless challenge `<expires>.<difficulty>.<random>.<hmac>`; the server keeps nothing until it is redeemed. */
export function issueChallenge(secret: string, difficulty: number, nowSec: number, purpose: ChallengePurpose = "challenge"): InstallChallenge {
  const body = `${nowSec + CHALLENGE_TTL_SEC}.${difficulty}.${randomBytes(12).toString("base64url")}`;
  return { challenge: `${body}.${sign(secret, purpose, body)}`, difficulty };
}

type ChallengeCheck = { ok: true; expiresAt: number } | { ok: false; reason: "malformed" | "signature" | "expired" | "work" };

/** Checks the signature, expiry and that sha256(challenge + nonce) has the difficulty the challenge was issued with. */
export function verifyChallenge(secret: string, challenge: string, nonce: string, nowSec: number, purpose: ChallengePurpose = "challenge"): ChallengeCheck {
  const parts = challenge.split(".");
  if (parts.length !== 4) return { ok: false, reason: "malformed" };
  const [expires, difficulty, random, sig] = parts as [string, string, string, string];
  const expiresAt = Number(expires), bits = Number(difficulty);
  if (!Number.isInteger(expiresAt) || !Number.isInteger(bits) || !random) return { ok: false, reason: "malformed" };
  if (!sameSig(sig, sign(secret, purpose, `${expires}.${difficulty}.${random}`))) return { ok: false, reason: "signature" };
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

export function issueReadToken(secret: string, nowSec: number): ReadTokenResponse {
  const expires_at = nowSec + READ_TOKEN_DAYS * 86400;
  const body = `${randomBytes(16).toString("base64url")}.${expires_at}`;
  return { token: `${body}.${sign(secret, "read-token", body)}`, expires_at };
}

export function verifyReadToken(secret: string, token: string, nowSec: number): string | null {
  const [id, expires, sig, extra] = token.split(".");
  if (!id || !sig || extra !== undefined || Number(expires) <= nowSec) return null;
  return sameSig(sig, sign(secret, "read-token", `${id}.${expires}`)) ? id : null;
}
