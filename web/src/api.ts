import { InstallChallenge, ReadTokenError, ReadTokenResponse, UsersResponse, UserWords } from "@lets-tag/shared";
import { z } from "zod/mini";
import { apiBase } from "./config.ts";
import { proofOfWork, turnstile } from "./proof.ts";
import { load, save } from "./storage.ts";

const demoMode = import.meta.env.VITE_DEMO === "true" ||
  (import.meta.env.MODE === "development" && !import.meta.env.VITE_API_BASE);
export const demo = demoMode ? await import("./demo.ts") : null;
const key = "lets-tag.read";
const REQUEST_TIMEOUT_MS = 15_000;
const TURNSTILE_ATTEMPTS = 2;
const TOKEN_PATH = "read-token";
const CHALLENGE_PATH = TOKEN_PATH + "/challenge";
const TokenFailure = z.object({ error: ReadTokenError });
let reader = demo ? undefined : ReadTokenResponse.safeParse(load(key)).data;
let pending: Promise<string> | undefined;

class ApiError extends Error {
  name = "ApiError";
  readonly path: string;
  readonly status: number;
  constructor(path: string, status: number) {
    super(`/v1/${path} returned HTTP ${status}`);
    this.path = path;
    this.status = status;
  }
}

export class RateLimit extends ApiError {
  name = "RateLimit";
  readonly seconds: number;
  constructor(path: string, response: Response) {
    super(path, response.status);
    this.seconds = Number(response.headers.get("Retry-After"));
  }
}

function request(path: string, body?: object, token?: string) {
  return demo ? demo.request(path, body) : fetch(apiBase + "/v1/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      ...(body && { "Content-Type": "application/json" }),
      ...(token && { Authorization: "Bearer " + token }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

function json(path: string, response: Response): Promise<unknown> {
  if (response.status === 429) throw new RateLimit(path, response);
  if (!response.ok) throw new ApiError(path, response.status);
  return response.json();
}

async function verify() {
  for (let attempt = 0; attempt < TURNSTILE_ATTEMPTS; attempt++) {
    const ticket = demo ? "demo" : await turnstile().catch(() => undefined);
    if (!ticket) break;
    const response = await request(TOKEN_PATH, { turnstile: ticket });
    if (response.status !== 400) return response;
    const error = TokenFailure.safeParse(await response.json()).data?.error;
    if (error === ReadTokenError.def.entries.turnstile_unavailable) break;
    if (error !== ReadTokenError.def.entries.turnstile_failed) return response;
  }

  const response = await request(CHALLENGE_PATH);
  const challenge = InstallChallenge.parse(await json(CHALLENGE_PATH, response));
  return request(TOKEN_PATH, { challenge: challenge.challenge, nonce: await proofOfWork(challenge) });
}

async function issue() {
  const response = await verify();
  reader = ReadTokenResponse.parse(await json(TOKEN_PATH, response));
  if (!demo) save(key, reader);
  return reader.token;
}

export async function readToken() {
  if (reader && reader.expires_at * 1000 > Date.now()) return reader.token;
  return pending ??= issue().finally(() => { pending = undefined; });
}

async function users(action: string, body: object) {
  const token = await readToken();
  const path = "users/" + action;
  let response = await request(path, body, token);
  if (response.status === 401) {
    if (reader?.token === token) {
      reader = undefined;
      save(key, null);
    }
    response = await request(path, body, await readToken());
  }
  return json(path, response);
}

export const lookup = async (uid: number) => UsersResponse.parse(await users("lookup", { uids: [uid] }));
export const byName = async (name: string) => UsersResponse.parse(await users("by-name", { name }));
export const words = async (uid: number) => UserWords.parse(await users("words", { uid }));
