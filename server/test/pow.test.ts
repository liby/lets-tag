import { leadingZeroBits, solvePow } from "@lets-tag/shared";
import { describe, expect, it } from "vitest";
import { issueChallenge, issueReadToken, issueToken, verifyChallenge, verifyReadToken, verifyToken } from "../src/pow.ts";

const SECRET = "test-secret";
const NOW = 1_800_000_000;

describe("leadingZeroBits", () => {
  it("counts bits across bytes", () => {
    expect(leadingZeroBits(Buffer.from([0xff]))).toBe(0);
    expect(leadingZeroBits(Buffer.from([0x01]))).toBe(7);
    expect(leadingZeroBits(Buffer.from([0x00, 0x00, 0x20]))).toBe(18);
  });
});

describe("install challenge", () => {
  const { challenge } = issueChallenge(SECRET, 10, NOW);

  it("accepts a nonce whose hash has the issued difficulty, until it expires", async () => {
    const nonce = await solvePow(challenge, 10);
    expect(verifyChallenge(SECRET, challenge, nonce, NOW)).toEqual({ ok: true, expiresAt: NOW + 600 });
    expect(verifyChallenge(SECRET, challenge, nonce, NOW + 601)).toEqual({ ok: false, reason: "expired" });
  });

  it("rejects too little work, a lowered difficulty, another secret's signature and garbage", () => {
    const hard = issueChallenge(SECRET, 30, NOW).challenge; // "0" meets 30 bits with chance 2⁻³⁰
    expect(verifyChallenge(SECRET, hard, "0", NOW)).toEqual({ ok: false, reason: "work" });
    const [exp, , rand, sig] = challenge.split(".");
    expect(verifyChallenge(SECRET, `${exp}.0.${rand}.${sig}`, "0", NOW)).toEqual({ ok: false, reason: "signature" });
    expect(verifyChallenge(SECRET, issueChallenge("other", 0, NOW).challenge, "0", NOW)).toEqual({ ok: false, reason: "signature" });
    expect(verifyChallenge(SECRET, "a.b.c", "0", NOW)).toEqual({ ok: false, reason: "malformed" });
  });
});

describe("install token", () => {
  it("round-trips and rejects tampering", () => {
    const { token, install } = issueToken(SECRET);
    expect(verifyToken(SECRET, token)).toBe(install);
    expect(verifyToken("other", token)).toBeNull();
    expect(verifyToken(SECRET, `x${token}`)).toBeNull();
    expect(verifyToken(SECRET, "nodot")).toBeNull();
  });
});

it("binds a read token to its expiry", () => {
  const { token, expires_at } = issueReadToken(SECRET, NOW);
  expect(expires_at).toBe(NOW + 30 * 86400);
  expect(verifyReadToken(SECRET, token, expires_at - 1)).toBe(token.split(".")[0]);
  expect(verifyReadToken(SECRET, token, expires_at)).toBeNull();
  expect(verifyReadToken(SECRET, token.replace(String(expires_at), String(expires_at + 1)), NOW)).toBeNull();
});
