/** Enough distinct observers to settle quorum and majority; a version keeps no more than this. */
export const MAX_OBSERVERS = 16;

/**
 * What a reported version needs before it counts: `n` distinct installs, so no single reader decides what a reply says,
 * or one of the operator's `trusted` seed installs, so a cold start needs no second reader. Trusted installs only
 * qualify a version; they never outweigh readers. Removing an id withdraws what only it reported at the next table
 * generation.
 */
export interface Quorum {
  n: number;
  trusted: string[];
}

export interface Config {
  databaseUrl: string;
  port: number;
  /** Rotating the HMAC key invalidates every install token and read token. */
  secret: string;
  turnstileSecret: string | null;
  webOrigins: string[];
  quorum: Quorum;
  /** Leading zero bits required of sha256(challenge + nonce); each extra bit doubles the client's work. */
  powDifficulty: number;
  /** `COLLECT=off` is the remote switch: clients stop uploading and /v1/observe drops what arrives. */
  collect: boolean;
  /** Request header carrying the client IP when behind a proxy (Railway, Cloudflare); unset = socket address. */
  ipHeader: string | null;
  /** Anthropic key for the online classifier; without it the server classifies nothing itself. */
  anthropicKey: string | null;
  /** US dollars the online classifier may spend per rolling 24 hours, unusable answers included. Larger = more spent. */
  haikuDailyUsd: number;
  /** Bearer token of the operator API (/op/v1); unset = those routes do not exist. */
  operatorToken: string | null;
}

/** US dollars the online classifier may spend per calendar month (UTC), the ceiling the operator accepted. */
export const HAIKU_MONTHLY_USD = 10;

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`${name} must be an integer`);
  return n;
}

export function required(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} is required`);
  return v;
}

/** `QUORUM` and `TRUSTED_INSTALLS` (comma-separated install ids). */
export function loadQuorum(): Quorum {
  const n = int("QUORUM", 2);
  // A version keeps at most MAX_OBSERVERS ids, so a larger quorum would never be reached.
  if (n < 1 || n > MAX_OBSERVERS) throw new Error(`QUORUM must be between 1 and ${MAX_OBSERVERS}`);
  return { n, trusted: (process.env.TRUSTED_INSTALLS ?? "").split(",").map((s) => s.trim()).filter(Boolean) };
}

export function loadConfig(): Config {
  const powDifficulty = int("POW_DIFFICULTY", 18);
  // Above 256 no sha256 has enough leading zeros, and the client would hash forever.
  if (powDifficulty < 0 || powDifficulty > 256) throw new Error("POW_DIFFICULTY must be between 0 and 256");
  return {
    databaseUrl: required("DATABASE_URL"),
    port: int("PORT", 7457),
    secret: required("SECRET"),
    turnstileSecret: process.env.TURNSTILE_SECRET || null,
    webOrigins: (process.env.WEB_ORIGINS ?? "https://liby.github.io").split(",").map((s) => s.trim()).filter(Boolean),
    quorum: loadQuorum(),
    powDifficulty,
    collect: process.env.COLLECT !== "off",
    ipHeader: process.env.IP_HEADER?.toLowerCase() || null,
    anthropicKey: process.env.ANTHROPIC_API_KEY || null,
    // About $9 a month; HAIKU_MONTHLY_USD caps the month whatever this is set to.
    haikuDailyUsd: num("HAIKU_DAILY_USD", 0.3),
    operatorToken: process.env.OPERATOR_TOKEN || null,
  };
}
