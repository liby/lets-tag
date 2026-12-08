import { z } from "zod";
import type { Rendered } from "./prompt.ts";

/** A classifier the server runs itself, unattended. */
export interface OnlineClassifier {
  /** classifiers.ts CLASSIFIERS id. */
  id: string;
  /** `output` is null when the answer is cut off or not JSON; the request was paid for either way. */
  ask(r: Rendered): Promise<{ output: unknown; model: string; usage: Usage }>;
  /** The most `r` can cost, whatever the answer: what the budget holds back while it is in flight. */
  maxUsd(r: Rendered): number;
}

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  usd: number;
}

export class ClassifierHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`classifier ${status}: ${body.slice(0, 300)}`);
    this.status = status;
  }
}

const ENDPOINT = "https://api.anthropic.com/v1/messages";
const API_VERSION = "2026-10-21";
const HAIKU = "claude-haiku-5-5";
/**
 * USD per million tokens of each model the classifiers call; a Haiku prompt over LONG_PROMPT tokens pays the long
 * prices for the whole request.
 */
const PRICES: Record<string, { input: number; output: number; long?: { input: number; output: number } }> = {
  [HAIKU]: { input: 0.1, output: 0.5, long: { input: 0.5, output: 2.5 } },
  "claude-sonnet-5-5": { input: 2, output: 10 },
};
const LONG_PROMPT = 100_000;
/** Input tokens the API adds for structured output, with room to spare. */
const OVERHEAD_TOKENS = 1000;
/** Input tokens one picture can cost at scripts/op.ts PICTURE_MAX_PX on its long side, with room to spare. */
const PICTURE_TOKENS = 5000;

function usdOf(model: string, input: number, output: number): number {
  const price = PRICES[model];
  if (!price) throw new Error(`no price for ${model}`);
  const p = input > LONG_PROMPT && price.long ? price.long : price;
  return (input * p.input + output * p.output) / 1e6;
}
/** Enough for MAX_TARGETS floors with every question answered. */
const MAX_TOKENS = 6000;

const Response = z.object({
  model: z.string(),
  stop_reason: z.string().nullable(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});

/** A JPEG sent with the request, numbered by its position as prompt.ts `[图片k]` expects. */
export interface Picture {
  mediaType: "image/jpeg";
  base64: string;
}

/** One request to `model`; `output` is null when the answer is cut off or not JSON, paid for either way. */
export async function askClaude(apiKey: string, model: string, r: Rendered, pictures: Picture[] = []): Promise<{ output: unknown; model: string; usage: Usage }> {
  const content = [
    ...pictures.map((p) => ({ type: "image", source: { type: "base64", media_type: p.mediaType, data: p.base64 } })),
    { type: "text", text: r.user },
  ];
  const res = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": API_VERSION, "content-type": "application/json" },
    body: JSON.stringify({
      model,
      max_tokens: MAX_TOKENS,
      system: r.system,
      messages: [{ role: "user", content }],
      output_config: { format: { type: "json_schema", schema: r.schema } },
    }),
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok) throw new ClassifierHttpError(res.status, await res.text());
  const body = Response.parse(await res.json());
  const usage = {
    inputTokens: body.usage.input_tokens,
    outputTokens: body.usage.output_tokens,
    usd: usdOf(model, body.usage.input_tokens, body.usage.output_tokens),
  };
  const text = body.content.find((c) => c.type === "text")?.text;
  let output: unknown = null;
  if (body.stop_reason !== "max_tokens" && text) {
    try {
      output = JSON.parse(text);
    } catch {}
  }
  return { output, model: body.model, usage };
}

export function haikuClassifier(apiKey: string): OnlineClassifier {
  return {
    id: HAIKU,
    ask: (r) => askClaude(apiKey, HAIKU, r),
    maxUsd: (r) => maxClaudeUsd(HAIKU, r),
  };
}

/** The most one `askClaude` request can cost, whatever the answer. */
export function maxClaudeUsd(model: string, r: Rendered, pictures = 0): number {
  // No token is shorter than a byte of UTF-8.
  const bytes = Buffer.byteLength(r.system) + Buffer.byteLength(r.user) + Buffer.byteLength(JSON.stringify(r.schema));
  return usdOf(model, bytes + OVERHEAD_TOKENS + pictures * PICTURE_TOKENS, MAX_TOKENS);
}
