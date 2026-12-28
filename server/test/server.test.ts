// Runs against a real Postgres when TEST_DATABASE_URL is set; each run uses its own database and drops it afterwards.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { inspect } from "node:util";
import { HOT_MAX, labelText, solvePow, ReadTokenResponse, STYLE_TEXT, UsersResponse, UserWords, type HotObservation, type ObserveRequest, type ReplyObservation, type ThreadHot } from "@lets-tag/shared";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import { contextOf, digest } from "../scripts/compare.ts";
import { MAX_AGE_SEC } from "../src/aggregate.ts";
import { createApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { close, connect, migrate, type Db } from "../src/db/client.ts";
import { auditSnapshot, replyRows } from "../src/db/queries/cards.ts";
import { pendingReplies } from "../src/db/queries/classifications.ts";
import { optOut, withFrozenItems } from "../src/db/queries/installs.ts";
import { confirmedPids, verifyNames } from "../src/db/queries/observations.ts";
import { saveOverride } from "../src/db/queries/overrides.ts";
import { purgeExpired } from "../src/db/queries/retention.ts";
import { extractWords } from "../src/db/queries/words.ts";
import { Glossary, loadGlossaryData, type GlossaryData } from "../src/glossary.ts";
import { ClassifierHttpError, type OnlineClassifier, type Usage } from "../src/claude.ts";
import { issueChallenge, issueReadToken, issueToken } from "../src/pow.ts";
import { RateLimiter } from "../src/ratelimit.ts";
import { HOT_PROMPT_VER, PROMPT_VER, type Rendered } from "../src/prompt.ts";
import { sliceAuthors, sliceContext, type Slice } from "../src/slice.ts";
import { TableStore } from "../src/table.ts";
import { Worker } from "../src/worker.ts";
import { vocabulary } from "../src/words.ts";
import { GLOSSARY, hotAnswers, replyAnswers, type AnswerSpec } from "./fixtures.ts";

const url = process.env.TEST_DATABASE_URL;
const OPERATOR_TOKEN = "operator-test-token";

const config: Config = {
  databaseUrl: url ?? "",
  port: 0,
  secret: "test-secret",
  quorum: { n: 2, trusted: [] },
  powDifficulty: 4,
  turnstileSecret: null,
  webOrigins: ["https://test.example"],
  collect: true,
  ipHeader: "x-test-ip",
  anthropicKey: null,
  haikuDailyUsd: 1,
  operatorToken: null,
};

const USAGE: Usage = { inputTokens: 1000, outputTokens: 200, usd: 0.01 };
/** What FakeClassifier says a request can cost at most. */
const MAX_USD = 0.03;

interface Request {
  kind: "title" | "hot" | "reply";
  /** Texts of the floors asked about, in slice order. */
  targets: string[];
  towardOp: boolean;
  /** The rendered input, as the model reads it. */
  user: string;
}

interface InputFloor {
  楼: string;
  内容: string;
  引用?: unknown;
  候选对象?: Record<string, string>;
}

/**
 * Answers keyed by a target's text; targets not listed support every candidate. `respond` changes how a request with
 * that target is answered: an Error is thrown, `cut` returns an answer cut off, `omit` leaves that floor out.
 */
class FakeClassifier implements OnlineClassifier {
  id = "claude-haiku-5-5";
  requests: Request[] = [];
  respond: Record<string, Error | "cut" | "omit"> = {};
  private script: Record<string, AnswerSpec>;
  constructor(script: Record<string, AnswerSpec>) {
    this.script = script;
  }
  maxUsd(): number {
    return MAX_USD;
  }
  async ask(r: Rendered): Promise<{ output: unknown; model: string; usage: Usage }> {
    const input = JSON.parse(r.user) as { 楼层?: InputFloor[] };
    if (!input.楼层) {
      this.requests.push({ kind: "title", targets: [], towardOp: false, user: r.user });
      return { output: { title_claim: 0.9 }, model: "test-model", usage: USAGE };
    }
    const kind = input.楼层.some((f) => "引用" in f) ? "reply" : "hot";
    const towardOp = JSON.stringify(r.schema).includes('"toward_op"');
    const targets = input.楼层.filter((f) => f.候选对象);
    this.requests.push({ kind, targets: targets.map((f) => f.内容), towardOp, user: r.user });
    for (const f of targets) {
      const how = this.respond[f.内容];
      if (how instanceof Error) throw how;
      if (how === "cut") return { output: null, model: "test-model", usage: USAGE };
    }
    const items = targets
      .filter((f) => this.respond[f.内容] !== "omit")
      .map((f) => {
        const spec = this.script[f.内容] ?? {};
        const cs = Object.keys(f.候选对象!);
        const a = replyAnswers({ ...spec, stances: cs.map((_, i) => spec.stances?.[i] ?? [1, 0]) }, cs);
        return {
          floor: f.楼,
          stances: cs.map((c) => ({ c, ...a.stances[c], ...(kind === "reply" ? { strong: a.strong?.[c] ?? 0 } : {}) })),
          ...(kind === "reply" ? { purpose: a.purpose, sarcasm: a.sarcasm, insult: a.insult, self_declared: a.selfDeclared, images_seen: false, why: "测试" } : {}),
          ...(towardOp ? { toward_op: hotAnswers({ toward_op: { agree: 0.1, disagree: 0.1, neither: 0.8 }, ...spec }, []).towardOp } : {}),
        };
      });
    return { output: { targets: items }, model: "test-model", usage: USAGE };
  }
}

const NOW = Math.floor(Date.now() / 1000);
const reply = (pid: number, uid: number, lou: number, own_text: string, extra: Partial<ReplyObservation> = {}): ReplyObservation => ({
  pid, uid, lou, postdate: NOW - 3600, own_text, quoted: null, image_only: false, ...extra,
});
/** `hot`: NGA's 热点回复 as the thread's first page shows them. */
const thread = (tid: number, fid: number, subject: string, replies: ReplyObservation[], hot: HotObservation[] = []): ObserveRequest["batch"][number] => ({
  tid, fid, subject, op_excerpt: "测试主楼摘要", op_uid: 1, page: 1, pages_total: 1, replies, hot,
});
/** A reply as NGA's hot reply box shows it. */
const boxed = (r: ReplyObservation): HotObservation => ({ pid: r.pid, uid: r.uid, text: r.own_text, image_only: r.image_only });

const REPLIES = [
  reply(1001, 901, 1, "Wei 太强了"),
  reply(1002, 902, 2, "", { image_only: true }),
  reply(1003, 903, 3, "BLG 一般"),
  reply(1004, 904, 4, "TES 才行"),
  reply(1005, 905, 5, "随便说说 blg"),
  reply(1006, 906, 6, "TES 加油"),
];
const HOT_THREAD = thread(100, 479, "BLG 稳了", REPLIES, REPLIES.slice(0, 5).map(boxed));
const FIRST_HOT = [1001, 1002, 1003, 1004, 1005];
const LATER_HOT = [1006, 1001, 1002, 1003, 1004];
const SCRIPT: Record<string, AnswerSpec> = {
  "Wei 太强了": { stances: [[0.9, 0.05], [0.2, 0.1]], toward_op: { agree: 0.8, disagree: 0.1, neither: 0.1 } },
  "BLG 一般": { toward_op: { agree: 0.2, disagree: 0.65, neither: 0.15 } },
  "TES 才行": { toward_op: { agree: 0.05, disagree: 0.05, neither: 0.9 } },
  "随便说说 blg": { stances: [[0.3, 0.3]], toward_op: { agree: 0.9, disagree: 0.05, neither: 0.05 } },
  "TES 加油": { stances: [[0.1, 0.8], [0.1, 0.1]], toward_op: { agree: 0.1, disagree: 0.75, neither: 0.15 } },
  "BLG 不太行": { stances: [[0.05, 0.3]] },
};

describe.skipIf(!url)("server with Postgres", () => {
  const database = `t_${randomBytes(4).toString("hex")}`;
  const glossary = new Glossary(GLOSSARY);
  const forms = ["青团 blg", "青团blg"].map((form) => ({ form, term: form, entity: "t:blg", needs_context: false, gloss: "" }));
  const vocab = vocabulary({ ...GLOSSARY, forms: [...GLOSSARY.forms, ...forms] });
  let admin: Db, db: Db, sql: Db["$client"], tables: TableStore, worker: Worker, classifier: FakeClassifier;
  let app: ReturnType<typeof createApp>, opApp: ReturnType<typeof createApp>;
  const [A, B, C] = [issueToken(config.secret), issueToken(config.secret), issueToken(config.secret)];

  const call = (a: ReturnType<typeof createApp>, path: string, token: string | null, body?: unknown, headers: Record<string, string> = {}, method?: string) =>
    a.request(path, {
      method: method ?? (body === undefined ? "GET" : "POST"),
      headers: { "x-test-ip": "192.0.2.1", "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  const op = (method: string, path: string, body?: unknown, token = OPERATOR_TOKEN) => call(opApp, `/op/v1${path}`, token, body, {}, method);
  const work = async (body: Record<string, unknown>) => ((await (await op("POST", "/work", { classifier: "gpt-6.2-sol@medium", ...body })).json()) as { slices: Slice[] }).slices;
  const observe = (token: string, batch: ObserveRequest["batch"]) => call(app, "/v1/observe", token, { batch });
  const hot = async (pids: number[] = LATER_HOT) => (await (await call(app, "/v1/threads/hot", null, { tid: 100, pids })).json()) as ThreadHot;
  const generate = (collect = true, quorum = config.quorum) => tables.generate({ quorum, collect, nowSec: NOW, glossaryVer: glossary.version, teamOf: (key) => key });
  const newWorker = (extra: Partial<ConstructorParameters<typeof Worker>[0]> = {}) =>
    new Worker({ db, quorum: config.quorum, glossary, classifier, sleep: async () => {}, log: () => {}, ...extra });
  const asked = (kind: Request["kind"]) => classifier.requests.filter((r) => r.kind === kind).flatMap((r) => r.targets);
  const classificationOf = async (pid: number) => (await replyRows(db, config.quorum, NOW - 86400, glossary.version)).find((r) => r.pid === pid)!.classification;
  const spent = async () => (await sql<{ n: number }[]>`select count(*)::int as n from model_requests`)[0]!.n;

  beforeAll(async () => {
    admin = connect(url!);
    await admin.$client.unsafe(`create database ${database}`);
    const own = new URL(url!);
    own.pathname = `/${database}`;
    db = connect(own.href);
    sql = db.$client;
    await migrate(db);
    tables = new TableStore(db);
    app = createApp({ db, config, tables, glossary, vocab });
    opApp = createApp({ db, config: { ...config, operatorToken: OPERATOR_TOKEN }, tables, glossary, vocab });
    classifier = new FakeClassifier(SCRIPT);
    worker = newWorker();
  });

  afterAll(async () => {
    await sql?.end();
    await admin?.$client.unsafe(`drop database if exists ${database}`);
    await admin?.$client.end();
  });

  it("refuses to start on a database whose applied migrations differ from the code's", async () => {
    await expect(migrate(db)).resolves.toBeUndefined();
    const [first] = await sql<{ id: number; hash: string }[]>`select id, hash from drizzle.__drizzle_migrations order by created_at limit 1`;
    await sql`update drizzle.__drizzle_migrations set hash = 'edited' where id = ${first!.id}`;
    try {
      await expect(migrate(db)).rejects.toThrow(/applied migrations differ/);
    } finally {
      await sql`update drizzle.__drizzle_migrations set hash = ${first!.hash} where id = ${first!.id}`;
    }
    // Older code on a database a newer release migrated: drizzle applies nothing, so only the comparison catches it.
    const [newer] = await sql<{ id: number }[]>`insert into drizzle.__drizzle_migrations (hash, created_at) values ('newer', ${Number.MAX_SAFE_INTEGER}) returning id`;
    try {
      await expect(migrate(db)).rejects.toThrow(/applied migrations differ/);
    } finally {
      await sql`delete from drizzle.__drizzle_migrations where id = ${newer!.id}`;
    }
  });

  it("migrates stance reports without replacing an existing key or touching styles", async () => {
    const names = Object.values(loadGlossaryData().entities).map((e) => e.name);
    names.push("北岸队", "Mint Club");
    const cases = names.flatMap((name) => [
      [`${name} 粉`, labelText(name, 1)],
      [`${name} 黑`, labelText(name, -1)],
    ] as const);
    const unchanged = [...Object.values(STYLE_TEXT), "南岸队 黑", "南岸队黑"];
    await sql.begin(async (tx) => {
      await tx`create temporary table feedback (like public.feedback including all) on commit drop`;
      const rows = [...cases.map(([old]) => old), ...unchanged].map((label) => ({ uid: 81000000001, label, install: "test", reason: "outdated" }));
      await tx`insert into feedback ${tx(rows)}`;
      const updated = await tx.file(new URL("../drizzle/0003_feedback_label_spacing.sql", import.meta.url));
      expect(updated.count).toBe(cases.length);
      const migrated = await tx<{ label: string }[]>`select label from feedback`;
      expect(migrated.map((r) => r.label).sort()).toEqual([...cases.map(([, current]) => current), ...unchanged].sort());
    });
  });

  it("mints a token for a solved challenge, once", async () => {
    // Solved with the extension's solver, so a change on either side that breaks the other fails here.
    const { challenge, difficulty } = (await (await call(app, "/v1/install/challenge", null)).json()) as { challenge: string; difficulty: number };
    const nonce = await solvePow(challenge, difficulty);
    const res = await call(app, "/v1/install", null, { challenge, nonce });
    expect(res.status).toBe(200);
    const { token } = (await res.json()) as { token: string };
    expect((await call(app, "/v1/feedback", token, { uid: 1, label: "BLG粉", reason: "outdated" })).status).toBe(204);
    expect((await call(app, "/v1/install", null, { challenge, nonce })).status).toBe(400);
  });

  it("requires a valid token to write, but not to read hot replies", async () => {
    const batch = [thread(1, 479, "x", [])];
    expect((await call(app, "/v1/observe", null, { batch })).status).toBe(401);
    expect((await call(app, "/v1/observe", `${A.token}x`, { batch })).status).toBe(401);
    expect((await call(app, "/v1/threads/hot", null, { tid: 1, pids: Array(HOT_MAX + 1).fill(1) })).status).toBe(400);
  });

  it("keeps read challenges and tokens separate from installs and redeems each challenge once", async () => {
    const { challenge, difficulty } = issueChallenge(config.secret, 4, NOW, "read-challenge");
    const proof = { challenge, nonce: await solvePow(challenge, difficulty) };
    expect(await (await call(app, "/v1/install", null, proof)).json()).toEqual({ error: "challenge_signature" });
    const { token } = ReadTokenResponse.parse(await (await call(app, "/v1/read-token", null, proof)).json());
    expect(await (await call(app, "/v1/read-token", null, proof)).json()).toEqual({ error: "challenge_used" });
    expect((await call(app, "/v1/users/lookup", A.token, { uids: [1] })).status).toBe(401);
    expect((await call(app, "/v1/users/lookup", token, { uids: [1] })).status).toBe(503);
    expect((await observe(token, [])).status).toBe(401);
  });

  it("allows a Turnstile test key off-host and distinguishes an outage from a rejection", async () => {
    const body = { turnstile: "test" };
    expect(await (await call(app, "/v1/read-token", null, body)).json()).toEqual({ error: "turnstile_unavailable" });
    const web = createApp({ db, config: { ...config, turnstileSecret: "test" }, tables, glossary, vocab });
    const verify = vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const redeem = async (response?: Response) => {
      if (response) verify.mockResolvedValueOnce(response);
      return (await call(web, "/v1/read-token", null, body)).json();
    };
    try {
      const success = { success: true, hostname: "test.example" };
      const testKey = { success: true, hostname: "other.example", metadata: { result_with_testing_key: true } };
      expect(await redeem(Response.json(success))).toMatchObject({ token: expect.any(String) });
      expect(await redeem(Response.json({ ...success, hostname: "other.example" }))).toEqual({ error: "turnstile_failed" });
      expect(await redeem(Response.json(testKey))).toMatchObject({ token: expect.any(String) });
      const rejected = (codes: string[]) => redeem(Response.json({ success: false, "error-codes": codes }));
      for (const code of ["invalid-input-response", "timeout-or-duplicate", "missing-input-response"]) {
        expect(await rejected([code])).toEqual({ error: "turnstile_failed" });
      }
      expect(await rejected(["internal-error"])).toEqual({ error: "turnstile_unavailable" });
      expect(await rejected([])).toEqual({ error: "turnstile_unavailable" });
      expect(await redeem(Response.json({ ...testKey, success: false }))).toEqual({ error: "turnstile_unavailable" });
      expect(await redeem(new Response(null, { status: 503 }))).toEqual({ error: "turnstile_unavailable" });
      expect(await redeem()).toEqual({ error: "turnstile_unavailable" });
      expect(await redeem(Response.json({}))).toEqual({ error: "turnstile_unavailable" });
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toMatch(/internal-error.*503.*TypeError.*SyntaxError/);
      expect(logged).not.toMatch(/test|192\.0\.2\.1|offline/);
    } finally {
      warn.mockRestore();
      verify.mockRestore();
    }
  });

  it("allows preflights only for web origins and read routes", async () => {
    const preflight = async (path: string, origin: string) =>
      (await call(app, path, null, undefined, { origin, "access-control-request-headers": "authorization,content-type" }, "OPTIONS")).headers;
    const h = await preflight("/v1/users/lookup", "http://127.0.0.1:3456");
    expect(h.get("access-control-allow-origin")).toBe("http://127.0.0.1:3456");
    expect(h.get("access-control-max-age")).toBe("7200");
    expect((await preflight("/v1/read-token", "https://test.example")).get("access-control-allow-origin")).toBe("https://test.example");
    expect((await preflight("/v1/users/by-name", "http://localhost.example")).has("access-control-allow-origin")).toBe(false);
    expect((await preflight("/v1/observe", "https://test.example")).has("access-control-allow-origin")).toBe(false);
  });

  it("exposes Retry-After on rate-limited web requests", async ({ onTestFinished }) => {
    const limit = vi.spyOn(RateLimiter.prototype, "takeAll").mockReturnValue(37);
    onTestFinished(() => { limit.mockRestore(); });
    const origin = config.webOrigins[0]!;
    for (const res of [
      await call(app, "/v1/users/lookup", reader, { uids: [81000000001] }, { origin }),
      await call(app, "/v1/read-token", null, { turnstile: "sample" }, { origin }),
    ]) {
      expect(res.status).toBe(429);
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-expose-headers")?.toLowerCase().split(/,\s*/)).toContain("retry-after");
      expect(res.headers.get("retry-after")).toBe("37");
    }
  });

  it("stores observations but classifies nothing before quorum, and ignores other boards", async () => {
    const res = await observe(A.token, [HOT_THREAD, thread(200, 12345, "别的版", [reply(2001, 999, 1, "BLG")])]);
    expect(res.status).toBe(202);
    expect(await worker.runOnce()).toBe(0);
    expect(classifier.requests).toHaveLength(0);
    const [count] = await sql<{ n: number }[]>`select count(*)::int as n from posts`;
    expect(count!.n).toBe(6);
    const [row] = await sql`select observers from posts where pid = 1001`;
    expect(row!.observers).toEqual([A.install]);
  });

  it("keeps an edited version, or one that disagrees on the author, apart and counts each install once", async () => {
    await observe(B.token, [HOT_THREAD]);
    await observe(B.token, [HOT_THREAD]);
    await observe(C.token, [thread(100, 479, "BLG 稳了", [reply(1004, 904, 4, "TES 才行！")])]);
    const rows = await sql<{ observers: string[] }[]>`select observers from posts where pid = 1004 order by cardinality(observers) desc`;
    expect(rows.map((r) => r.observers.length)).toEqual([2, 1]);
    // The same text under two authors reaches no quorum.
    await observe(A.token, [thread(500, 479, "作者对不上", [reply(5001, 951, 1, "BLG 加油")])]);
    await observe(B.token, [thread(500, 479, "作者对不上", [reply(5001, 952, 1, "BLG 加油")])]);
    const authors = await sql<{ uid: string; observers: string[] }[]>`select uid, observers from posts where pid = 5001 order by uid`;
    expect(authors.map((r) => [Number(r.uid), r.observers.length])).toEqual([[951, 1], [952, 1]]);
    expect(await confirmedPids(db, [1004, 5001, 5002], config.quorum)).toEqual(new Set([1004]));
  });

  it("classifies the title, then the hot replies' box text with toward_op, then the thread's quorum replies together without", async () => {
    expect(await worker.runOnce()).toBe(3);
    expect(classifier.requests.map((r) => [r.kind, r.towardOp])).toEqual([["title", false], ["hot", true], ["reply", false]]);
    expect(asked("hot").sort()).toEqual(["BLG 一般", "TES 才行", "Wei 太强了", "随便说说 blg"]);
    expect(asked("reply").sort()).toEqual(["BLG 一般", "TES 加油", "TES 才行", "Wei 太强了", "随便说说 blg"]);
    expect(await sql`select prompt_ver from title_classifications where tid = 100`).toEqual([{ prompt_ver: HOT_PROMPT_VER }]);
    const [j] = await sql`select candidates, prompt_ver from hot_classifications where pid = 1001`;
    expect(j!.prompt_ver).toBe(HOT_PROMPT_VER);
    expect(j!.candidates).toEqual([{ key: "p:wei", name: "Wei" }, { key: "t:blg", name: "BLG" }]);
    expect(await sql`select classifier, model, prompt_ver from classifications where pid = 1001`).toEqual([{ classifier: "claude-haiku-5-5", model: "test-model", prompt_ver: PROMPT_VER }]);
    expect(await worker.runOnce()).toBe(0);
  });

  it("serves the asked hot replies in the asked order with confidence gating, and says which have not reached quorum", async () => {
    const h = await hot([...FIRST_HOT, 9999]);
    expect(h.title_has_claim).toBe(true);
    expect(h.hot.map((r) => [r.pid, r.seen, r.classified, r.toward_op, r.side])).toEqual([
      [1001, true, true, "agree", { name: "Wei", dir: 1 }],
      [1002, true, true, null, null],
      [1003, true, true, null, { name: "BLG", dir: 1 }],
      [1004, true, true, null, { name: "TES", dir: 1 }],
      [1005, true, true, "agree", null],
      [9999, false, false, null, null],
    ]);
    expect(h.hot[1]!.image_only).toBe(true);
  });

  it("classifiers a reply that turns hot later from its box text, apart from its classification as a reply", async () => {
    classifier.requests.length = 0;
    const later = LATER_HOT.map((pid) => boxed(REPLIES.find((r) => r.pid === pid)!));
    await observe(A.token, [thread(100, 479, "BLG 稳了", [], later)]);
    expect((await hot()).hot[0]).toMatchObject({ pid: 1006, seen: false });
    await observe(B.token, [thread(100, 479, "BLG 稳了", [], later)]);
    const before = await hot();
    expect(before.hot[0]).toMatchObject({ pid: 1006, seen: true, classified: false });
    expect(await worker.runOnce()).toBe(1);
    expect(classifier.requests).toMatchObject([{ kind: "hot", targets: ["TES 加油"], towardOp: true }]);
    const after = await hot();
    expect(after.hot[0]).toMatchObject({ pid: 1006, classified: true, toward_op: "disagree", side: { name: "TES", dir: -1 } });
  });

  it("classifiers hot replies again after the title changes, skipping opted-out authors", async () => {
    expect((await call(app, "/v1/optout", C.token, { uid: 904 })).status).toBe(204);
    const retitled = { ...HOT_THREAD, subject: "TES 不行了", replies: [], hot: [] };
    for (const t of [A, B, C, issueToken(config.secret)]) await observe(t.token, [retitled]);
    expect((await hot()).hot.find((r) => r.pid === 1001)).toMatchObject({ classified: false, side: null }); // its answers were about the old title
    classifier.requests.length = 0;
    expect(await worker.runOnce()).toBe(2); // the title, then hot replies 1001, 1003, 1005 and 1006; 1004's author opted out
    expect(classifier.requests.map((r) => r.kind)).toEqual(["title", "hot"]);
    expect(classifier.requests[1]!.towardOp).toBe(true);
    expect(asked("hot").sort()).toEqual(["BLG 一般", "TES 加油", "Wei 太强了", "随便说说 blg"]);
    const [j] = await sql`select candidates from hot_classifications where pid = 1001 order by created_at desc limit 1`;
    expect(j!.candidates).toEqual([{ key: "p:wei", name: "Wei" }, { key: "t:tes", name: "TES" }]); // the new title's team
    expect(await worker.runOnce()).toBe(0);
    const h = await hot();
    expect(h.hot.find((r) => r.pid === 1004)).toMatchObject({ classified: true, toward_op: null, side: null });
  });

  it("scopes the audit to visible authors and distinguishes observed from qualified names", async () => {
    const post = { ...thread(930, 479, "测试", [reply(9301, 1931, 1, "测试甲"), reply(9302, 1932, 2, "测试乙")]), op_uid: 1931 };
    const named = { ...post, op_name: "虚构甲" };
    await observe(A.token, [named]);
    await observe(B.token, [post]);
    const read = (uids: number[] | "all" = [1931]) => auditSnapshot(db, config.quorum, NOW - MAX_AGE_SEC, glossary.version, uids);
    const first = await read();
    expect(first.rows.map(r => r.pid)).toEqual([9301]);
    expect(first.seen.has(1931)).toBe(true);
    expect(first.qualified.has(1931)).toBe(false);
    await observe(B.token, [named]);
    expect((await read()).qualified.has(1931)).toBe(true);
    const full = async () => (await read("all")).rows.some(r => r.uid === 1931);
    expect(await full()).toBe(true);
    await optOut(db, 1931, NOW + 86400);
    expect(await full()).toBe(false);
    expect(await read()).toMatchObject({ rows: [], seen: new Set() });
  });

  it("keeps whether a reply's own words held a picture, past the text purge", async () => {
    const pictured = thread(900, 479, "看图", [reply(9001, 991, 1, "BLG 这样说：\n[图片]"), reply(9002, 992, 2, "BLG 加油")]);
    for (const t of [A, B]) await observe(t.token, [pictured]);
    await sql`update posts set own_text = null where tid = 900`;
    const rows = (await replyRows(db, config.quorum, NOW - 86400, glossary.version)).filter((r) => r.tid === 900);
    expect(rows.map((r) => [r.pid, r.hasImage]).sort()).toEqual([[9001, true], [9002, false]]);
  });

  it("keeps only NGA attachment paths of pictures, and asks a better classifier about them", async () => {
    const pictured = reply(9101, 993, 1, "BLG 你看：\n[图片][图片]", {
      images: ["https://img.nga.178.com/attachments/mon_202612/01/a.jpg", "https://elsewhere.example/attachments/b.jpg"],
      quoted: { pid: null, uid: null, text: "[图片]", images: ["//img.nga.cn/attachments/mon_202612/02/c.png"] },
    });
    for (const t of [A, B]) await observe(t.token, [thread(910, 479, "看图", [pictured])]);
    expect(await sql`select images, quoted_images from posts where pid = 9101`).toEqual([{ images: ["mon_202612/01/a.jpg", ""], quoted_images: ["mon_202612/02/c.png"] }]);
    await observe(C.token, [thread(910, 479, "看图", [{ ...pictured, images: [] }])]);
    expect(await sql`select 1 from posts where pid = 9101`).toHaveLength(2); // other pictures, another version
    while ((await worker.runOnce()) > 0);
    const imageWork = async () =>
      (await work({ scope: "images" })).flatMap((s) => s.floors).filter((f) => f.target?.pid === 9101);
    // A picture without a known path can never be seen, so neither version waits in the queue for one.
    expect(await imageWork()).toEqual([]);
    const second = "https://img.nga.178.com/attachments/mon_202612/01/b.jpg";
    for (const t of [A, B]) await observe(t.token, [thread(910, 479, "看图", [{ ...pictured, images: ["https://img.nga.178.com/attachments/mon_202612/01/a.jpg", second] }])]);
    const [target] = await imageWork();
    expect([target?.images, target?.quote?.images]).toEqual([["mon_202612/01/a.jpg", "mon_202612/01/b.jpg"], ["mon_202612/02/c.png"]]);
  });

  it("keeps the replies' text out of the log when storing an upload fails, even with postgres.js debug on", async () => {
    const debugUrl = new URL(url!);
    debugUrl.pathname = `/${database}`;
    debugUrl.searchParams.set("debug", "true");
    const debugDb = connect(debugUrl.href);
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await sql`alter table posts rename column own_text to own_text_away`;
    try {
      const debugApp = createApp({ db: debugDb, config, tables: new TableStore(debugDb), glossary, vocab });
      const res = await call(debugApp, "/v1/observe", A.token, { batch: [thread(310, 479, "x", [reply(3101, 1, 1, "一段只在帖子里的话")])] });
      expect(res.status).toBe(500);
      expect(logged).toHaveBeenCalled();
      expect(logged.mock.calls.flat().map((x) => inspect(x)).join("\n")).not.toContain("一段只在帖子里的话");
    } finally {
      await sql`alter table posts rename column own_text_away to own_text`;
      logged.mockRestore();
      await close(debugDb);
    }
  });

  it("stops counting a reply's old classification once a corrected glossary finds no one in it", async () => {
    for (const t of [A, B]) await observe(t.token, [thread(660, 479, "随便聊聊", [reply(6601, 994, 1, "左手 太强了")])]);
    while ((await worker.runOnce()) > 0);
    const corrected = { ...GLOSSARY, version: "gtest-corrected", forms: GLOSSARY.forms.filter((f) => f.form !== "左手") };
    const reclassifying = newWorker({ glossary: new Glossary(corrected) });
    expect(await classificationOf(6601)).not.toBeNull();
    while ((await reclassifying.runOnce()) > 0);
    expect(await classificationOf(6601)).toBeNull();
    await purgeExpired(db, NOW, "gtest-later"); // the next glossary version drops the corrected one's skips
    expect(await classificationOf(6601)).toBeNull();
    while ((await worker.runOnce()) > 0); // a glossary that names someone in it again asks again
    expect(await classificationOf(6601)).not.toBeNull();
  });

  it("asks again after a glossary change only about the replies whose candidates or entries it changed", async () => {
    const replies = [reply(6701, 995, 1, "Wei 加油 词表甲"), reply(6702, 996, 2, "TES 加油 词表")];
    for (const t of [A, B]) await observe(t.token, [thread(670, 479, "BLG 稳了吗", replies)]);
    while ((await worker.runOnce()) > 0);
    const earlier = await classificationOf(6701);
    const extended: GlossaryData = { ...GLOSSARY, version: "gtest-extended", forms: [...GLOSSARY.forms, { form: "词表甲", entity: null, term: "词表甲", needs_context: false, gloss: "测试词" }] };
    classifier.requests.length = 0;
    const extendedWorker = newWorker({ glossary: new Glossary(extended) });
    while ((await extendedWorker.runOnce()) > 0);
    expect(asked("reply")).toEqual(["Wei 加油 词表甲"]);
    expect(await sql`select glossary_ver from classifications where pid = 6702`).toEqual([{ glossary_ver: "gtest-extended" }]);
    // The newer classification, under the extended glossary, reads the reply the other way.
    await sql`update classifications set answers = jsonb_set(answers, '{stances,p:wei}', '{"support": 0, "oppose": 1, "neutral": 0, "not_about": 0}') where pid = 6701 and glossary_ver = 'gtest-extended'`;
    classifier.requests.length = 0;
    while ((await worker.runOnce()) > 0); // and back: the earlier classifications still match the earlier glossary
    expect(asked("reply")).toEqual([]);
    expect(await classificationOf(6701)).toEqual(earlier);
  });

  it("drops uploads when collection is switched off", async () => {
    const off = createApp({ db, config: { ...config, collect: false }, tables, glossary, vocab });
    const res = await call(off, "/v1/observe", A.token, { batch: [thread(300, 479, "x", [reply(3001, 1, 1, "x")])] });
    expect(res.status).toBe(202);
    expect(await sql`select 1 from posts where pid = 3001`).toHaveLength(0);
  });

  it("skips replies that name no entity, once per glossary version, but still classifiers NGA's hot replies", async () => {
    const replies = [reply(6001, 981, 1, "今天天气不错"), reply(6002, 982, 2, "哈哈哈哈哈哈")];
    const chat = thread(600, 479, "今天聊点别的", replies, [boxed(replies[1]!)]);
    for (const t of [A, B]) await observe(t.token, [chat]);
    classifier.requests.length = 0;
    while ((await worker.runOnce()) > 0);
    expect(classifier.requests.map((r) => [r.kind, ...r.targets])).toEqual([["title"], ["hot", "哈哈哈哈哈哈"]]);
    expect(await sql`select pid from skipped_replies where pid in (6001, 6002) order by pid`).toEqual([{ pid: "6001" }, { pid: "6002" }]);
  });

  it("stops asking once the day's spending reaches the budget, unusable answers included", async () => {
    const steady = reply(6101, 983, 1, "BLG 稳");
    const busy = thread(610, 479, "BLG 稳了吗", [steady, reply(6102, 984, 2, "BLG 不稳")], [boxed(steady)]);
    for (const t of [A, B]) await observe(t.token, [busy]);
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    // Room for one request at the most it can cost: the title, the hot reply and the replies cannot all be sent.
    const capped = newWorker({ budget: { dailyUsd: MAX_USD } });
    classifier.requests.length = 0;
    expect(await capped.runOnce()).toBe(1); // the title
    expect(await capped.runOnce()).toBe(0);
    expect(classifier.requests).toHaveLength(1);
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    classifier.respond["BLG 稳"] = "cut";
    const before = await spent();
    const twice = newWorker({ budget: { dailyUsd: MAX_USD + USAGE.usd / 2 } });
    expect(await twice.runOnce()).toBe(0); // the hot reply, whose answer was cut off; no room left for the replies
    expect((await spent()) - before).toBe(1);
    expect(await twice.runOnce()).toBe(0); // and it was paid for
    expect(await sql`select pid from classifications where pid in (6101, 6102)`).toEqual([]);
    delete classifier.respond["BLG 稳"];
  });

  it("counts a request whose outcome is unknown at the most it can cost, and an error response at nothing", async () => {
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    for (const t of [A, B]) await observe(t.token, [thread(611, 479, "BLG 稳了吗", [reply(6111, 985, 1, "BLG 超时")])]);
    while ((await worker.runOnce()) > 0);
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    await sql`delete from classifications where pid = 6111`;
    const usdToday = async () => (await sql<{ usd: number }[]>`select coalesce(sum(usd), 0)::float8 as usd from model_requests where created_at > now() - interval '1 day'`)[0]!.usd;
    classifier.respond["BLG 超时"] = new ClassifierHttpError(500, "");
    await newWorker({}).runOnce();
    expect(await usdToday()).toBe(0);
    classifier.respond["BLG 超时"] = new DOMException("timed out", "TimeoutError");
    await newWorker({}).runOnce();
    expect(await usdToday()).toBeCloseTo(3 * MAX_USD);
    delete classifier.respond["BLG 超时"];
  });

  it("lets concurrent workers share one budget, and stops at the month's ceiling whatever the day allows", async () => {
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    for (const t of [A, B]) await observe(t.token, [thread(612, 479, "BLG 稳了吗", [reply(6121, 988, 1, "BLG 甲")]), thread(613, 479, "BLG 稳了吗", [reply(6131, 989, 1, "BLG 乙")])]);
    classifier.requests.length = 0;
    const capped = { budget: { dailyUsd: MAX_USD } };
    await Promise.all([newWorker(capped).runOnce(), newWorker(capped).runOnce()]);
    expect(classifier.requests).toHaveLength(1);
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    const [month] = await sql<{ usd: number }[]>`select coalesce(sum(usd), 0)::float8 as usd from model_requests where created_at >= date_trunc('month', now(), 'UTC')`;
    classifier.requests.length = 0;
    await newWorker({ budget: { dailyUsd: 1, monthlyUsd: month!.usd + MAX_USD / 2 } }).runOnce();
    expect(classifier.requests).toHaveLength(0);
  });

  it("backs a failing request off after its retries without holding up the rest of the pass", async () => {
    await sql`update model_requests set created_at = now() - interval '25 hours'`;
    for (const t of [A, B]) await observe(t.token, [thread(630, 479, "BLG 稳了吗", [reply(6301, 986, 1, "BLG 出错")]), thread(631, 479, "BLG 稳了吗", [reply(6311, 987, 1, "BLG 正常")])]);
    classifier.respond["BLG 出错"] = new ClassifierHttpError(500, "");
    classifier.requests.length = 0;
    await worker.runOnce();
    expect(await sql`select pid from classifications where pid in (6301, 6311)`).toEqual([{ pid: "6311" }]);
    expect(asked("reply").filter((t) => t === "BLG 出错")).toHaveLength(3);
    classifier.requests.length = 0;
    await worker.runOnce();
    expect(asked("reply")).not.toContain("BLG 出错");
    delete classifier.respond["BLG 出错"];
  });

  it("sends nothing more about a slice whose author opts out while it waits to be sent", async () => {
    for (const t of [A, B]) await observe(t.token, [thread(650, 479, "BLG 稳了吗", [reply(6501, 990, 1, "BLG 撤下")])]);
    classifier.respond["BLG 撤下"] = new ClassifierHttpError(500, "");
    const optingOut = newWorker({ sleep: () => optOut(db, 990, NOW + 86400) });
    classifier.requests.length = 0;
    while ((await optingOut.runOnce()) > 0);
    expect(asked("reply").filter((t) => t === "BLG 撤下")).toHaveLength(1); // the retry after the backoff is not sent
    delete classifier.respond["BLG 撤下"];
  });

  it("sends nothing more about a slice whose quoted author opts out while it waits to be sent", async () => {
    const quoting = reply(6521, 1252, 1, "BLG 引他的话", { quoted: { pid: 6520, uid: 1253, text: "BLG 原话", images: [] } });
    for (const t of [A, B]) await observe(t.token, [thread(652, 479, "BLG 稳了吗", [quoting])]);
    classifier.respond["BLG 引他的话"] = new ClassifierHttpError(500, "");
    const optingOut = newWorker({ sleep: () => optOut(db, 1253, NOW + 86400) });
    classifier.requests.length = 0;
    for (let pass = 0; pass < 2; pass++) await optingOut.runOnce(); // with the quote, then rebuilt without it
    const sent = classifier.requests.filter((r) => r.targets.includes("BLG 引他的话"));
    expect(sent.map((r) => r.user.includes("BLG 原话"))).toEqual([true, false, false, false]); // rebuilt without the quote
    delete classifier.respond["BLG 引他的话"];
  });

  it("sends nothing more of a quote readers name different authors for once any of them opts out", async () => {
    const source = (uid: number) => thread(654, 479, "闲聊", [reply(6540, uid, 1, "原句在别的帖")]);
    const quoting = reply(6531, 1256, 1, "BLG 跟着说", { quoted: { pid: 6540, uid: null, text: "原句在别的帖", images: [] } });
    for (const t of [A, B]) await observe(t.token, [source(1254), thread(653, 479, "BLG 稳了吗", [quoting])]);
    await observe(C.token, [source(1255)]);
    classifier.respond["BLG 跟着说"] = new ClassifierHttpError(500, "");
    const optingOut = newWorker({ sleep: () => optOut(db, 1255, NOW + 86400) });
    classifier.requests.length = 0;
    for (let pass = 0; pass < 2; pass++) await optingOut.runOnce(); // with the quote, then rebuilt without it
    const sent = classifier.requests.filter((r) => r.targets.includes("BLG 跟着说"));
    expect(sent.map((r) => r.user.includes("原句在别的帖"))).toEqual([true, false, false, false]);
    delete classifier.respond["BLG 跟着说"];
  });

  it("rechecks a quote attributed to a withdrawn author during backoff", async () => {
    const quoting = reply(6551, 1260, 1, "BLG 再看", { quoted: { pid: 6550, uid: 1261, text: "引用片段", images: [] } });
    for (const t of [A, B]) await observe(t.token, [thread(655, 479, "BLG 稳了吗", [quoting])]);
    classifier.respond["BLG 再看"] = new ClassifierHttpError(500, "");
    const retry = newWorker({ sleep: async () => {
      await observe(C.token, [thread(657, 479, "闲聊", [reply(6550, 1262, 1, "引用片段")])]);
      await optOut(db, 1262, NOW + 86400);
    } });
    classifier.requests.length = 0;
    await retry.runOnce();
    delete classifier.respond["BLG 再看"];
    expect(asked("reply").filter(t => t === "BLG 再看")).toHaveLength(1);
  });

  it("asks about a title only once its thread has a hot reply readers see", async () => {
    const quiet = reply(6561, 1258, 1, "BLG 还行");
    for (const t of [A, B]) await observe(t.token, [thread(656, 479, "BLG 怎么样", [quiet])]);
    classifier.requests.length = 0;
    while ((await worker.runOnce()) > 0);
    expect(asked("reply")).toContain("BLG 还行");
    expect(classifier.requests.map((r) => r.kind)).not.toContain("title");
    for (const t of [A, B]) await observe(t.token, [thread(656, 479, "BLG 怎么样", [], [boxed(quiet)])]);
    classifier.requests.length = 0;
    while ((await worker.runOnce()) > 0);
    expect(classifier.requests.map((r) => r.kind)).toEqual(["title", "hot"]);
  });

  it("stores no unanswered floor and leaves it pending", async () => {
    for (const t of [A, B]) await observe(t.token, [thread(640, 479, "BLG 稳了吗", [reply(6401, 988, 1, "BLG 空答"), reply(6402, 989, 2, "BLG 有答")])]);
    classifier.respond["BLG 空答"] = "omit";
    const omitting = newWorker();
    while ((await omitting.runOnce()) > 0);
    expect(await sql`select pid from classifications where pid in (6401, 6402)`).toEqual([{ pid: "6402" }]);
    delete classifier.respond["BLG 空答"];
    await newWorker().runOnce();
    expect(await sql`select pid from classifications where pid in (6401, 6402) order by pid`).toEqual([{ pid: "6401" }, { pid: "6402" }]);
  });

  it("classifiers new replies before reclassifying, under a new prompt, only those that took a side and no better one redid", async () => {
    const old = [reply(6801, 997, 1, "BLG 旧帖"), reply(6802, 998, 2, "BLG 不太行"), reply(6803, 996, 3, "BLG 重做过")];
    for (const t of [A, B]) await observe(t.token, [thread(680, 479, "BLG 稳了吗", old)]);
    while ((await worker.runOnce()) > 0);
    // A better classifier's old reading is redone too; one it already redid under the current prompt is not.
    await sql`update classifications set prompt_ver = 'p0', classifier = 'claude-sonnet-5-5' where pid = 6801`;
    await sql`insert into classifications select pid, content_hash, 'claude-sonnet-5-5', prompt_ver, terms_hash, glossary_ver, model, candidates, answers, images_seen, why, stance from classifications where pid = 6803`;
    await sql`update classifications set prompt_ver = 'p0' where pid in (6802, 6803) and classifier = 'claude-haiku-5-5'`;
    for (const t of [A, B]) await observe(t.token, [thread(681, 479, "BLG 稳了吗", [reply(6811, 999, 1, "BLG 新帖")])]);
    classifier.requests.length = 0;
    await worker.runOnce(1);
    expect(asked("reply")).toEqual(["BLG 新帖"]);
    while ((await worker.runOnce()) > 0);
    expect(asked("reply")).toEqual(["BLG 新帖", "BLG 旧帖"]);
  });

  describe("operator API", () => {
    const pid = 12001;
    const sliceOf = async () => ((await (await op("GET", `/replies/${pid}`)).json()) as { slice: Slice }).slice;
    /** Sol's answers for every target of `s`: oppose all candidates. */
    const opposing = (s: Slice) => ({
      targets: s.floors
        .filter((f) => f.target)
        .map((f) => ({
          floor: f.ref,
          stances: f.target!.candidates.map((_, i) => ({ c: `c${i}`, support: 0, oppose: 0.9, neutral: 0.1, not_about: 0, strong: 0 })),
          purpose: { argue: 0.6, cheer: 0, attack: 0.3, troll: 0.1, mediate: 0, info: 0, offtopic: 0 },
          sarcasm: 0.1,
          insult: 0.1,
          self_declared: 0,
          images_seen: false,
          why: "本地",
        })),
    });
    const submit = (s: Slice, extra: Record<string, unknown> = {}) =>
      op("POST", "/classifications", { classifier: "gpt-6.2-sol@medium", prompt_ver: PROMPT_VER, model: "local-model", attached: null, slice: s, output: opposing(s), ...extra });
    const stance = async (key = "p:wei") => (await classificationOf(pid))!.stances[key];

    beforeAll(async () => {
      for (const t of [A, B]) await observe(t.token, [thread(1200, 479, "BLG 稳了吗", [reply(pid, 1201, 1, "Wei 太强了")])]);
      while ((await worker.runOnce()) > 0);
    });

    it("exists only with a token set, and refuses a wrong one", async () => {
      expect((await call(app, "/op/v1/work", null, { classifier: "gpt-6.2-sol@medium" })).status).toBe(404);
      expect((await op("POST", "/work", { classifier: "gpt-6.2-sol@medium" }, "wrong")).status).toBe(401);
      expect((await op("POST", "/work", { classifier: "nobody" })).status).toBe(400);
      expect((await op("POST", "/work", { classifier: "gpt-6.2-sol@medium", scope: "all" })).status).toBe(400);
      const from = (token: string) => call(opApp, "/op/v1/work", token, { classifier: "gpt-6.2-sol@medium" }, { "x-test-ip": "192.0.2.9" });
      for (let i = 0; i < 20; i++) expect((await from("wrong")).status).toBe(401);
      const blocked = await from(OPERATOR_TOKEN);
      expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
      expect(blocked.status).toBe(429);
    });

    it("counts a better classifier's classification over the online one, drops what they contradict each other on, and refuses one under a stale prompt or glossary", async () => {
      expect(await stance()).toMatchObject({ support: 0.9 });
      const targets = (await work({ limit: 50 })).flatMap((w) => w.floors).flatMap((f) => (f.target ? [f.target] : []));
      expect(targets.some((t) => t.pid === pid)).toBe(true); // the online classification does not stand in for it
      const mine = targets.find((t) => t.pid === pid)!;
      // A version the operator's run already tried is not handed out again.
      expect((await work({ limit: 50, exclude: [[pid, mine.contentHash]] })).flatMap((w) => w.floors).some((f) => f.target?.pid === pid)).toBe(false);
      const s = await sliceOf();
      expect((await submit(s, { prompt_ver: "s0" })).status).toBe(409);
      const tampered = { ...s, floors: s.floors.map((f) => (f.target ? { ...f, target: { ...f.target, termsHash: "old" } } : f)) };
      expect(await (await submit(tampered)).json()).toEqual({ results: [{ pid, ok: false, reason: "stale_terms" }] });
      expect(await (await submit(s)).json()).toEqual({ results: [{ pid, ok: true, images_seen: false }] });
      expect(await sql`select model from classifications where pid = ${pid} and classifier = 'gpt-6.2-sol@medium'`).toEqual([{ model: "local-model" }]);
      expect(await stance("t:blg")).toMatchObject({ oppose: 0.9 });
      expect(await stance()).toBeUndefined(); // the online classifier said support at YES or above
      const review = (await (await op("GET", "/review")).json()) as { conflicts: { pid: number; entities: string[] }[] };
      expect(review.conflicts.filter((r) => r.pid === pid)).toEqual([expect.objectContaining({ entities: ["p:wei"] })]);
    });

    it("keeps a person's reading over every classification, frozen in the labeled set until its author opts out", async () => {
      const hash = (await sliceOf()).floors.find((f) => f.target)!.target!.contentHash;
      const put = (body: Record<string, unknown>) => op("PUT", `/overrides/${pid}`, { source: "random", by: "tester", content_hash: hash, ...body });
      // A correction names the version the person read.
      expect((await op("PUT", `/overrides/${pid}`, { source: "random", by: "tester", stances: [{ key: "t:blg", stance: "support" }] })).status).toBe(400);
      expect((await put({ stances: [{ key: "t:nobody", stance: "support" }] })).status).toBe(400);
      const shown = await sliceOf();
      expect((await put({ stances: [{ key: "t:blg", stance: "support" }], item: { ...shown, subject: "别的标题" } })).status).toBe(409);
      // A reading names a version some reader reported, which need not be the winner; only the winner's slice is kept.
      expect((await put({ content_hash: "unknown", stances: [{ key: "t:blg", stance: "support" }] })).status).toBe(404);
      await observe(C.token, [thread(1200, 479, "BLG 稳了吗", [reply(pid, 1201, 1, "Wei 太强了，改过")])]);
      const [other] = await sql`select content_hash from posts where pid = ${pid} and own_text = 'Wei 太强了，改过'`;
      expect(await (await put({ content_hash: other!.content_hash, stances: [{ key: "t:blg", stance: "support" }] })).json()).toMatchObject({ pid, frozen: false });
      expect((await op("DELETE", `/overrides/${pid}?content_hash=${other!.content_hash}`)).status).toBe(204);
      expect(await (await put({ stances: [{ key: "t:blg", stance: "support" }], sarcasm: false })).json()).toMatchObject({ pid, frozen: true });
      // The reading replaces only BLG's stance, and says nothing about the pictures.
      expect(await classificationOf(pid)).toMatchObject({ candidates: [{ key: "p:wei", name: "Wei" }, { key: "t:blg", name: "BLG" }], imagesSeen: false });
      expect(await stance("t:blg")).toMatchObject({ support: 1 });
      expect(await stance()).toBeUndefined(); // still the classifiers' conflict, which the reading leaves alone
      await submit(await sliceOf()); // classifying it again does not touch the override
      expect(await stance("t:blg")).toMatchObject({ support: 1 });

      const gold = (await (await op("GET", "/gold")).json()) as { items: { pid: number; item: Slice | null }[]; classifications: { pid: number; classifier: string }[] };
      expect(gold.items.find((i) => i.pid === pid)!.item!.floors.some((f) => f.target?.pid === pid)).toBe(true);
      expect(gold.classifications.filter((j) => j.pid === pid).map((j) => j.classifier).sort()).toEqual(["claude-haiku-5-5", "gpt-6.2-sol@medium"]);
      const drawn = (await (await op("POST", "/gold/sample", { n: 200 })).json()) as { slices: Slice[] };
      expect(drawn.slices.length).toBeGreaterThan(0);
      expect(drawn.slices.flatMap((s) => s.floors).some((f) => f.target?.pid === pid)).toBe(false);

      const { content_hash } = (await (await put({ stances: [{ key: "t:blg", stance: "support" }] })).json()) as { content_hash: string };
      expect((await op("DELETE", `/overrides/${pid}?content_hash=${content_hash}`)).status).toBe(204);
      expect(await stance("t:blg")).toMatchObject({ oppose: 0.9 });
      await put({ stances: [{ key: "t:blg", stance: "support" }] });
      await optOut(db, 1201, NOW + 86400);
      expect(await sql`select item from overrides where pid = ${pid}`).toEqual([{ item: null }]);
    });

    it("hides the words of a quoted author who opts out, and forgets a frozen slice that showed them", async () => {
      const quoting = reply(12101, 1211, 2, "BLG 说得对", { quoted: { pid: 12100, uid: 1210, text: "BLG 稳了", images: [] } });
      for (const t of [A, B]) await observe(t.token, [thread(1210, 479, "BLG 稳了吗", [quoting])]);
      const quoteOf = async () => ((await (await op("GET", "/replies/12101")).json()) as { slice: Slice }).slice.floors.find((f) => f.target)!.quote;
      expect(await quoteOf()).toMatchObject({ uids: [1210], text: "BLG 稳了" });
      const built = ((await (await op("GET", "/replies/12101")).json()) as { slice: Slice }).slice;
      const builtHash = built.floors.find((f) => f.target)!.target!.contentHash;
      expect(await (await op("PUT", "/overrides/12101", { source: "random", by: "tester", content_hash: builtHash, stances: [{ key: "t:blg", stance: "support" }] })).json()).toMatchObject({ frozen: true });
      await optOut(db, 1210, NOW + 86400);
      expect(await quoteOf()).toBeNull();
      expect(await sql`select item from overrides where pid = 12101`).toEqual([{ item: null }]);
      // A correction whose slice was built before the opt-out went through keeps no slice.
      const late = { pid: 12101, contentHash: builtHash, uid: 1211, stances: [], purpose: null, sarcasm: null, source: "random" as const, by: "tester", note: null };
      expect(await withFrozenItems(db, tx => saveOverride(tx, { ...late, item: built, itemUids: [1211, 1210] }))).toBe(false);
      expect(await sql`select item from overrides where pid = 12101`).toEqual([{ item: null }]);
    });

    it("leaves the opening post out once its author opts out, and keeps it in the labeled set only with its author known", async () => {
      const opened = (tid: number, pid: number, opUid: number | null) => ({ ...thread(tid, 479, "BLG 稳了吗", [reply(pid, 1361, 2, "BLG 稳了")]), op_uid: opUid });
      const unknownOp = [1362, 1365, 1366, 1367, 1368];
      for (const t of [A, B]) await observe(t.token, [opened(1360, 13601, 1360), ...unknownOp.map((tid) => opened(tid, tid * 10 + 1, null))]);
      const shown = async (pid: number) => ((await (await op("GET", `/replies/${pid}`)).json()) as { slice: Slice }).slice;
      const label = async (pid: number) => {
        const hash = (await shown(pid)).floors.find((f) => f.target)!.target!.contentHash;
        return (await (await op("PUT", `/overrides/${pid}`, { source: "random", by: "tester", content_hash: hash, stances: [{ key: "t:blg", stance: "support" }] })).json()) as { frozen: boolean };
      };
      // Only replies a label could be kept for are drawn to be labeled, however many others come first.
      for (const pid of [13601, ...unknownOp.map((tid) => tid * 10 + 1)]) await submit(await shown(pid), { classifier: "gpt-6.2-sol@low" });
      type Drawn = { slices: Slice[]; skipped: Record<string, number>; unknown_op_tids: number[] };
      const draw = async (n: number) => (await (await op("POST", "/gold/sample", { n, classified_by: "gpt-6.2-sol@low" })).json()) as Drawn;
      const targetsOf = (d: Drawn) => d.slices.flatMap((s) => s.floors).flatMap((f) => (f.target ? [f.target.pid] : []));
      expect(targetsOf(await draw(1))).toEqual([13601]);
      const all = await draw(200);
      expect(targetsOf(all)).toEqual([13601]);
      expect(all.skipped).toEqual({ no_slice: 0, unknown_op: 5, unknown_quote: 0 });
      expect(all.unknown_op_tids.sort()).toEqual(unknownOp);
      // A classification under another glossary is not one eval can compare with a slice drawn now.
      await sql`update classifications set glossary_ver = 'gtest-old' where pid = 13601 and classifier = 'gpt-6.2-sol@low'`;
      expect(targetsOf(await draw(1))).toEqual([]);
      await sql`update classifications set glossary_ver = ${glossary.version} where pid = 13601 and classifier = 'gpt-6.2-sol@low'`;
      expect(await shown(13601)).toMatchObject({ opExcerpt: "测试主楼摘要", opUids: [1360] });
      expect(await label(13601)).toMatchObject({ frozen: true });
      // An opening post whose author nobody reported cannot be dropped when they opt out, so its title is not kept.
      expect(await shown(13621)).toMatchObject({ opExcerpt: "测试主楼摘要", opUids: [] });
      expect(await label(13621)).toMatchObject({ frozen: false });
      // Nor one whose readers name different authors; any of them opting out takes the excerpt away.
      await observe(C.token, [opened(1362, 13621, 1363)]);
      await sql`update thread_fields set uid = 1364 where tid = 1362 and field = 'op_excerpt' and uid is null`;
      expect(await shown(13621)).toMatchObject({ opExcerpt: "测试主楼摘要", opUids: [1363, 1364] });
      expect(await label(13621)).toMatchObject({ frozen: false });
      await optOut(db, 1364, NOW + 86400);
      expect(await shown(13621)).toMatchObject({ opExcerpt: null, opUids: [] });

      await optOut(db, 1360, NOW + 86400);
      expect(await sql`select item from overrides where pid = 13601`).toEqual([{ item: null }]);
      expect(await shown(13601)).toMatchObject({ opExcerpt: null, opUids: [] });
      expect(await label(13601)).toMatchObject({ frozen: false }); // the title is still the opted-out author's
      // A purged excerpt read again comes back with its author, still left out.
      await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = 1360`;
      await purgeExpired(db, NOW, glossary.version);
      expect(await sql`select uid from thread_fields where tid = 1360 and field = 'op_excerpt'`).toEqual([{ uid: null }]);
      await observe(A.token, [opened(1360, 13601, 1360)]);
      expect(await sql`select uid from thread_fields where tid = 1360 and field = 'op_excerpt'`).toEqual([{ uid: "1360" }]);
      expect(await shown(13601)).toMatchObject({ opExcerpt: null, opUids: [] });
    });

    it("trusts a quote's author only when the stored floors agree, and hides the quote when any author they name opted out", async () => {
      const source = (uid: number) => reply(13200, uid, 1, "BLG 稳了");
      const quoting = reply(13201, 1322, 2, "BLG 说得对", { quoted: { pid: 13200, uid: null, text: "BLG 稳了", images: [] } });
      for (const t of [A, B]) await observe(t.token, [thread(1320, 479, "BLG 稳了吗", [source(1320), quoting])]);
      await observe(C.token, [thread(1320, 479, "BLG 稳了吗", [source(1321), quoting])]);
      const shown = async () => ((await (await op("GET", "/replies/13201")).json()) as { slice: Slice }).slice;
      const slice = await shown();
      expect(slice.floors.find((f) => f.target)!.quote).toMatchObject({ uids: [1320, 1321], text: "BLG 稳了" });
      // A quote nobody can be sure of the author of is not kept in the labeled set: no opt-out could remove it.
      const hash = slice.floors.find((f) => f.target)!.target!.contentHash;
      expect(await (await op("PUT", "/overrides/13201", { source: "random", by: "tester", content_hash: hash, stances: [{ key: "t:blg", stance: "support" }] })).json()).toMatchObject({ frozen: false });
      await optOut(db, 1321, NOW + 86400);
      expect(await (await op("POST", "/optouts", { uids: [1321, 1322] })).json()).toEqual({ opted_out: [1321] });
      expect((await shown()).floors.find((f) => f.target)!.quote).toBeNull();
    });

    it("keeps the classifications of a reply whose only name was in a quote hidden for an opt-out", async () => {
      const quoting = reply(13101, 1311, 2, "说得对", { quoted: { pid: 13100, uid: 1310, text: "BLG 稳了", images: [] } });
      for (const t of [A, B]) await observe(t.token, [thread(1310, 479, "闲聊", [quoting])]);
      while ((await worker.runOnce()) > 0);
      expect(await sql`select classifier from classifications where pid = 13101`).toEqual([{ classifier: "claude-haiku-5-5" }]);
      await optOut(db, 1310, NOW + 86400);
      expect((await work({ limit: 50 })).flatMap((s) => s.floors).some((f) => f.target?.pid === 13101)).toBe(false);
      expect(await sql`select classifier from classifications where pid = 13101`).toEqual([{ classifier: "claude-haiku-5-5" }]);
      expect(await sql`select 1 from skipped_replies where pid = 13101`).toEqual([]);
    });

    it("looks past any number of replies waiting for a hidden quote", async () => {
      const waiting = (tid: number, from: number) =>
        thread(tid, 479, "闲聊", Array.from({ length: 14 }, (_, i) => reply(from + i, 1400, i + 1, "说得对", { quoted: { pid: 14099, uid: 1401, text: "BLG 稳了", images: [] } })));
      for (const t of [A, B]) await observe(t.token, [waiting(1400, 14000), waiting(1401, 14020), waiting(1402, 14040)]);
      await optOut(db, 1401, NOW + 86400);
      const targets = (await work({ limit: 1 })).flatMap((x) => x.floors).flatMap((f) => (f.target ? [f.target.pid] : []));
      expect(targets.length > 0 && targets.every((pid) => pid < 14000 || pid >= 14100)).toBe(true);
    });

    it("leaves a reply out of the images queue while a quoted picture is hidden", async () => {
      const pic = (n: string) => `https://img.nga.178.com/attachments/mon_202612/05/${n}.jpg`;
      const quoting = reply(14101, 1411, 2, "BLG [图片]", { images: [pic("own")], quoted: { pid: 14100, uid: 1410, text: "[图片]", images: [pic("quoted")] } });
      for (const t of [A, B]) await observe(t.token, [thread(1410, 479, "看图", [quoting])]);
      const handed = async (scope: string) => (await work({ scope, limit: 50 })).flatMap((x) => x.floors).some((f) => f.target?.pid === 14101);
      expect(await handed("images")).toBe(true);
      await optOut(db, 1410, NOW + 86400);
      expect(await handed("images")).toBe(false);
      expect(await handed("pending")).toBe(true);
    });

    it("leaves image-only reclassification to classifiers that can see pictures", async () => {
      const path = "mon_202612/03/only.jpg";
      const image = reply(13311, 1331, 1, "[图片]", { image_only: true, images: [`https://img.nga.178.com/attachments/${path}`] });
      for (const t of [A, B]) await observe(t.token, [thread(1331, 479, "BLG", [image])]);
      const find = async (scope: string) => (await work({ scope, limit: 50 })).find((s) => s.floors.some((f) => f.target?.pid === 13311));
      const s = (await find("images"))!;
      const output = opposing(s);
      output.targets[0]!.images_seen = true;
      await submit(s, { attached: [path], output });
      await sql`update classifications set prompt_ver = 's2' where pid = 13311`;
      while ((await worker.runOnce()) > 0);
      expect((await classificationOf(13311))!.imagesSeen).toBe(true);
      expect(await find("reclassify")).toBeDefined();
    });

    it("asks to see a picture again once the glossary changed what the reply names, and not when it changed nothing", async () => {
      const path = "mon_202612/03/d.jpg";
      for (const t of [A, B]) await observe(t.token, [thread(1330, 479, "看图", [reply(13301, 1330, 1, "BLG [图片]", { images: [`https://img.nga.178.com/attachments/${path}`] })])]);
      const imageSlice = async () => (await work({ scope: "images", limit: 50 })).find((s) => s.floors.some((f) => f.target?.pid === 13301));
      const s = (await imageSlice())!;
      const seen = opposing(s);
      for (const t of seen.targets) t.images_seen = true;
      const stored = await op("POST", "/classifications", { classifier: "gpt-6.2-sol@medium", prompt_ver: PROMPT_VER, model: "local-model", attached: [path], slice: s, output: seen });
      expect(await stored.json()).toMatchObject({ results: [{ pid: 13301, ok: true, images_seen: true }] });
      expect(await imageSlice()).toBeUndefined();
      await sql`update classifications set glossary_ver = 'gtest-old' where pid = 13301`;
      expect(await imageSlice()).toBeUndefined(); // the same candidates: the classification is carried over
      expect(await sql`select glossary_ver from classifications where pid = 13301 and classifier = 'gpt-6.2-sol@medium'`).toEqual([{ glossary_ver: glossary.version }]);
      // A classification that did not see the picture is no answer to the images queue, whatever glossary it was made
      // under.
      await sql`update classifications set glossary_ver = 'gtest-old', images_seen = false where pid = 13301`;
      expect(await imageSlice()).toBeDefined();
      await sql`update classifications set glossary_ver = 'gtest-old', images_seen = true, terms_hash = 'stale' where pid = 13301`;
      expect(await imageSlice()).toBeDefined();
    });

    it("counts a picture reply as a repost only when the pictures are the same too", async () => {
      const pic = (n: string) => `https://img.nga.178.com/attachments/mon_202612/04/${n}.jpg`;
      const post = (pid: number, tid: number, image: string) => thread(tid, 479, "看图", [reply(pid, 1340, 1, "[图片]", { images: [image] })]);
      await observe(A.token, [post(13401, 1340, pic("a")), post(13402, 1341, pic("b")), post(13403, 1342, pic("a"))]);
      const hashes = Object.fromEntries((await sql`select pid, text_hash from posts where pid in (13401, 13402, 13403)`).map((r) => [r.pid, r.text_hash]));
      expect(hashes[13401]).not.toBe(hashes[13402]);
      expect(hashes[13401]).toBe(hashes[13403]);
    });

    it("narrows a backlog to the replies of its most active authors", async () => {
      const many = (tid: number, from: number) => thread(tid, 479, "闲聊", Array.from({ length: 20 }, (_, i) => reply(from + i, 1380, i + 1, `Wei 第 ${i} 次赢`)));
      for (const t of [A, B]) await observe(t.token, [many(1380, 13800), many(1381, 13820), many(1383, 13860), thread(1382, 479, "闲聊", [reply(13840, 1381, 1, "Wei 真能赢")])]);
      const authorsOf = (ss: Slice[]) => new Set(ss.flatMap((s) => s.floors.flatMap((f) => (f.target ? [f.uid] : []))));
      expect(authorsOf(await work({ authors: 1, limit: 50 }))).toEqual(new Set([1380]));
      expect((await op("POST", "/work", { classifier: "gpt-6.2-sol@medium", authors: 0 })).status).toBe(400);
      // A backlog with no recent replies still fills the slots, and an opted-out author takes none.
      await sql`update posts set postdate = postdate - interval '10 days'`;
      expect(authorsOf(await work({ authors: 1, limit: 50 }))).toEqual(new Set([1380]));
      await sql`update posts set postdate = postdate + interval '10 days'`;
      // 1400, ranked next, has only replies waiting for a hidden quote; the slot 1380 held goes to the author after.
      await optOut(db, 1380, NOW + 86400);
      const after = authorsOf(await work({ authors: 2, limit: 50 }));
      expect(after.size === 1 && !after.has(1380)).toBe(true);
    });

    const queueOf = (from: number, uid: number, n: number) =>
      Array.from({ length: n }, (_, i) => reply(from + i, uid, i + 1, `Wei 第 ${i} 次赢`, { postdate: NOW - 3600 - i }));
    /** Runs of the same author in the pending queue, among `uids`. */
    const queueRuns = async (uids: number[]) => {
      const v = { classifier: "gpt-6.2-sol@medium", promptVer: PROMPT_VER, glossaryVer: glossary.version };
      const runs: [number, number][] = [];
      for (const r of await pendingReplies(db, config.quorum, v, [v.classifier], "pending", [], 1000)) {
        if (!uids.includes(r.uid)) continue;
        const last = runs.at(-1);
        if (last?.[0] === r.uid) last[1]++;
        else runs.push([r.uid, 1]);
      }
      return runs;
    };
    const classifyFloors = async (from: number, to: number, output?: (s: Slice) => unknown) => {
      for (let pid = from; pid < to; pid++) {
        const { slice } = (await (await op("GET", `/replies/${pid}`)).json()) as { slice: Slice };
        expect((await submit(slice, output ? { output: output(slice) } : {})).status).toBe(200);
      }
    };

    it("queues each author's replies in rounds that count what is classified, so a backlog reaches many authors", async () => {
      for (const t of [A, B]) await observe(t.token, [thread(1390, 479, "闲聊", queueOf(13900, 1390, 20)), thread(1391, 479, "闲聊", queueOf(13950, 1391, 3))]);
      expect(await queueRuns([1390, 1391])).toEqual([[1390, 8], [1391, 3], [1390, 12]]);
      await classifyFloors(13900, 13908);
      // 1390's first round is classified: its next round waits behind 1391's first, though 1390 posts more.
      expect(await queueRuns([1390, 1391])).toEqual([[1391, 3], [1390, 12]]);
    });

    it("goes past an author's first round first for those a further reply may still label", async () => {
      // After a first round each: 1392 took no side, 1393 already has a label, 1394 took a side without a label yet.
      for (const t of [A, B]) {
        await observe(t.token, [
          thread(1392, 479, "闲聊", queueOf(13960, 1392, 10)),
          thread(1393, 479, "闲聊", queueOf(13970, 1393, 10)),
          thread(1394, 479, "闲聊", queueOf(13980, 1394, 10)),
          thread(1395, 479, "闲聊", queueOf(13990, 1395, 3)),
        ]);
      }
      const noSide = (s: Slice) => {
        const o = opposing(s);
        for (const t of o.targets) for (const st of t.stances) Object.assign(st, { oppose: 0, neutral: 1 });
        return o;
      };
      await classifyFloors(13960, 13968, noSide);
      await classifyFloors(13970, 13978);
      await classifyFloors(13980, 13988);
      await sql`insert into user_cards (uid, card) values (1393, ${JSON.stringify({ labels: [{ name: "Wei" }] })}::json)`;
      try {
        expect(await queueRuns([1392, 1393, 1394, 1395])).toEqual([[1395, 3], [1394, 2], [1393, 2], [1392, 2]]);
      } finally {
        await sql`delete from user_cards where uid = 1393`;
      }
    });

    it("keeps the model request ledger for the month it counts, and the day before it", async () => {
      await sql`delete from model_requests`;
      await sql`insert into model_requests (classifier, input_tokens, output_tokens, usd, created_at) values
        ('kept', 0, 0, 1, date_trunc('month', to_timestamp(${NOW}), 'UTC') + interval '1 minute'),
        ('dropped', 0, 0, 1, date_trunc('month', to_timestamp(${NOW}), 'UTC') - interval '2 days')`;
      await purgeExpired(db, NOW, glossary.version);
      expect(await sql`select classifier from model_requests`).toEqual([{ classifier: "kept" }]);
      await sql`delete from model_requests`;
    });

    it("knows the author of a quote that names only its floor from that stored floor", async () => {
      const quoting = reply(12111, 1251, 2, "BLG 也对", { quoted: { pid: 12110, uid: null, text: "BLG 稳", images: [] } });
      for (const t of [A, B]) await observe(t.token, [thread(1211, 479, "BLG 稳了吗", [reply(12110, 1250, 1, "BLG 稳"), quoting])]);
      const quoteOf = async () => ((await (await op("GET", "/replies/12111")).json()) as { slice: Slice }).slice.floors.find((f) => f.target)!.quote;
      expect(await quoteOf()).toMatchObject({ uids: [1250], text: "BLG 稳" });
      await optOut(db, 1250, NOW + 86400);
      expect(await quoteOf()).toBeNull();
    });
  });

  describe("user lookups", () => {
    const fan = 777;
    const { token } = issueReadToken(config.secret, NOW, "web");
    const lookup = async (uids: number[]) => UsersResponse.parse(await (await call(app, "/v1/users/lookup", token, { uids })).json());
    const byName = async (name: string) => UsersResponse.parse(await (await call(app, "/v1/users/by-name", token, { name })).json());

    beforeAll(async () => {
      const threads = [0, 1, 2, 3, 4].map((i) =>
        thread(400 + i, 479, `测试帖 ${i}`, [reply(4000 + i * 2, fan, 1, `BLG 加油 ${i}a`), reply(4001 + i * 2, fan, 2, `BLG 加油 ${i}b`)]),
      );
      threads.push(thread(405, 479, "虚构", [reply(4010, 778, 1, "路过")]));
      await observe(A.token, threads);
      await observe(B.token, threads);
      while ((await worker.runOnce()) > 0);
    });

    it("returns only requested users, with a stable version until the table changes", async () => {
      const version = await generate();
      const t = await lookup([fan, 778, 99999]);
      expect(t).toMatchObject({ table: { version, rule_ver: expect.stringMatching(/^S\d+\.\d+$/) }, collect: true });
      expect(Object.keys(t.users)).toEqual([String(fan), "778"]);
      const label = t.users[fan]!.card!.labels[0]!;
      expect(label).toMatchObject({ name: "BLG", dir: 1, tier: 2, n: 10 });
      expect(label.evidence).toHaveLength(5);
      expect(t.users[fan]).toMatchObject({ names: null, card: { activity: { replies: 10, classified: 10 } } });
      expect(t.users[778]!.card!.labels).toEqual([]);
      expect(await generate()).toBe(version);
    });

    it("counts old and new extension reports together for publication and review", async () => {
      for (const [t, label] of [[A, "BLG 粉"], [B, "BLG粉"], [C, "BLG 粉"]] as const) {
        expect((await call(app, "/v1/feedback", t.token, { uid: fan, label, reason: "stance_wrong" })).status).toBe(204);
      }
      expect((await lookup([fan])).users[fan]!.card!.labels).toHaveLength(1);
      await generate();
      expect((await lookup([fan])).users[fan]!.card!.labels).toEqual([]);
      const review = (await (await op("GET", "/review")).json()) as { reported: { uid: number; label: string }[] };
      expect(review.reported).toContainEqual(expect.objectContaining({ uid: fan, label: "BLG粉" }));
    });

    it("searches verified current and former names without splitting reply versions", async () => {
      const renamed = (name: string) => ({
        ...thread(400, 479, "测试帖 0", [reply(4000, fan, 1, "BLG 加油 0a", { name })]),
        op_uid: 8888, op_name: "虚构Äbc",
      });
      const before = await generate();
      for (const name of ["UID123", "虚构Äbc", "旧名a", "旧名A", "现名", "未核验"]) {
        await observe(A.token, [renamed(name)]);
        await observe(name === "未核验" ? A.token : B.token, [renamed(name)]);
      }
      expect((await byName("现名")).users).toEqual({});
      expect(await generate()).not.toBe(before);
      const t = await byName("  虚构ÄBC ");
      expect(t.users[fan]!.names).toEqual({ current: "现名", former: ["旧名A", "旧名a", "虚构Äbc"], seen_at: expect.any(Number) });
      expect(t.users[8888]).toMatchObject({ card: null, names: { current: "虚构Äbc", former: [] } });
      expect((await byName("虚构äbc")).users).toEqual({});
      expect((await byName("现名")).users).toEqual({ [fan]: t.users[fan] });
      expect(await sql`select 1 from posts where pid = 4000`).toHaveLength(1);
      expect(await sql`select 1 from user_names where name = 'UID123'`).toHaveLength(0);
    });

    it("requires a fresh quorum to make a former name current again", async () => {
      const report = (token: string, name: string) => observe(token, [{ ...thread(412, 479, "虚构", []), op_uid: 8890, op_name: name }]);
      for (const name of ["先前", "后来"]) {
        await report(A.token, name);
        await report(B.token, name);
      }
      for (let i = 0; i < 2; i++) await report(A.token, "先前");
      await generate();
      expect((await lookup([8890])).users[8890]!.names!.current).toBe("后来");
      await report(C.token, "先前");
      await generate();
      expect((await lookup([8890])).users[8890]!.names!.current).toBe("先前");
    });

    it("withdraws names seen only by a trusted install when trust ends", async () => {
      const seed = issueToken(config.secret);
      const report = (op_name: string) => ({ ...thread(410, 479, "虚构", []), op_uid: 8889, op_name });
      await observe(seed.token, [report("预装")]);
      await observe(A.token, [report("新名")]);
      await observe(B.token, [report("新名")]);
      const trusted = { n: 2, trusted: [seed.install] };
      await generate(true, trusted);
      expect((await lookup([8889])).users[8889]!.names!.current).toBe("新名");
      await observe(seed.token, [report("预装")]);
      await generate(true, trusted);
      expect((await lookup([8889])).users[8889]!.names!.current).toBe("预装");
      await generate();
      expect((await lookup([8889])).users[8889]!.names).toMatchObject({ current: "新名", former: [] });
    });

    it("hides the user from both indexes, ignores new sightings and restores the user on expiry", async () => {
      const before = (await lookup([fan])).users[fan];
      expect((await call(app, "/v1/optout", C.token, { uid: fan })).status).toBe(204);
      expect((await lookup([fan])).users).toEqual({});
      expect((await byName("现名")).users).toEqual({});
      expect(Object.keys((await byName("虚构Äbc")).users)).toEqual(["8888"]);
      const retry = await observe(A.token, [{ ...thread(411, 479, "虚构", []), op_uid: fan, op_name: "重传" }]);
      expect(retry.status).toBe(202);
      expect(await sql`select 1 from user_names where uid = ${fan} and name = '重传'`).toHaveLength(0);
      await generate();
      expect((await lookup([fan])).users).toEqual({});
      await generate();
      expect((await byName("现名")).users).toEqual({});
      expect(await sql`select 1 from user_cards where uid = ${fan}`).toHaveLength(1);
      expect(await (await op("GET", `/users/${fan}`)).json()).toMatchObject({ card: null });
      await sql`update optouts set expires_at = to_timestamp(${NOW}) where uid = ${fan}`;
      await generate();
      expect((await byName("现名")).users[fan]).toEqual(before);
    });

    it("restores a card without a nickname even when its contents have not changed", async () => {
      await call(app, "/v1/optout", C.token, { uid: 778 });
      await generate();
      expect((await lookup([778])).users).toEqual({});
      await sql`update optouts set expires_at = to_timestamp(${NOW}) where uid = 778`;
      await generate();
      expect((await lookup([778])).users[778]!.card).not.toBeNull();
    });

    it("flips the collect flag with a new version", async () => {
      const version = await generate(false);
      expect(await lookup([778])).toMatchObject({ table: { version }, collect: false });
    });

    const uids = Array.from({ length: 30 }, (_, i) => i + 1);
    const query = (token: string, ip = "192.0.2.2") => call(app, "/v1/users/lookup", token, { uids }, { "x-test-ip": ip });

    it("allows rapid extension paging only for UID lookups and counts a token across IPs", async () => {
      const { challenge, difficulty } = issueChallenge(config.secret, 4, NOW, "read-challenge");
      const proof = { challenge, nonce: await solvePow(challenge, difficulty) };
      const res = await call(app, "/v1/read-token", null, proof, { origin: "chrome-extension://test" });
      const { token } = ReadTokenResponse.parse(await res.json());
      for (let i = 0; i < 10; i++) expect((await query(token)).status).toBe(200);
      expect((await query(token, "192.0.2.3")).status).toBe(429);
      expect((await call(app, "/v1/users/words", token, { uid: 1 })).status).toBe(403);
    });

    it("limits web lookups across tokens without charging rejected requests", async () => {
      const fresh = () => issueReadToken(config.secret, NOW, "web").token;
      for (let i = 0; i < 5; i++) expect((await query(fresh())).status).toBe(200);
      const token = fresh();
      expect((await query(token)).status).toBe(429);
      expect((await query(token, "192.0.2.3")).status).toBe(200);
    });

    it("returns the longest wait across minute, hour and daily web quotas", async ({ onTestFinished }) => {
      let now = NOW * 1000;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      onTestFinished(() => { clock.mockRestore(); });
      const { token } = issueReadToken(config.secret, NOW, "web");
      const lookup = () => query(token, "192.0.2.4");
      for (let hour = 0; hour < 4; hour++) {
        for (let minute = 0; minute < 4; minute++) {
          now = NOW * 1000 + hour * 3600_000 + minute * 60_000;
          expect((await lookup()).status).toBe(200);
          const blocked = await lookup();
          expect(blocked.status).toBe(429);
          const untilHour = (60 - minute) * 60;
          const untilDay = (24 - hour) * 3600 - minute * 60;
          const seconds = minute < 3 ? 60 : hour < 3 ? untilHour : untilDay;
          expect(blocked.headers.get("retry-after")).toBe(String(seconds));
        }
      }
    });
  });

  it("limits self-removals per install and preserves longer opt-outs", async () => {
    const D = issueToken(config.secret);
    await optOut(db, 961, NOW + 90 * 86400);
    for (const uid of [961, 962, 963]) expect((await call(app, "/v1/optout", D.token, { uid })).status).toBe(204);
    expect((await call(app, "/v1/optout", D.token, { uid: 964 })).status).toBe(429);
    const rows = await sql`select round(extract(epoch from (expires_at - now())) / 86400)::int as days from optouts where uid in (961, 963) order by uid`;
    expect(rows).toEqual([{ days: 90 }, { days: 30 }]);
  });

  it("keeps verified names through a quorum increase and removal of a trusted install", async () => {
    const report = (token: string, op_name: string) => observe(token, [{ ...thread(413, 479, "虚构", []), op_uid: 8891, op_name }]);
    await report(A.token, "过期");
    await report(A.token, "最近");
    await report(A.token, "核验");
    await report(B.token, "核验");
    await report(A.token, "核验");
    expect(await sql`select 1 from user_names where uid = 8891 and name = '核验' and verified_at < last_seen`).toHaveLength(1);
    await report(C.token, "可信");
    await verifyNames(db, { n: 3, trusted: [C.install] });
    await generate(true, { n: 3, trusted: [] });
    expect(tables.lookup([8891])!.users).toEqual({});
    const cutoff = NOW - 30 * 86400;
    await sql`update user_names set last_seen = to_timestamp(${cutoff} + (name = '最近')::int) where uid = 8891`;
    await purgeExpired(db, NOW, glossary.version);
    const kept = await sql`select name from user_names where uid = 8891`;
    expect(kept.map((row) => row.name).sort()).toEqual(["可信", "最近", "核验"]);
  });

  it("purges raw text after 30 days and skips of other glossary versions, and takes a thread's title back when it is read again", async () => {
    await sql`insert into skipped_replies (pid, content_hash, glossary_ver) values (6001, 'x', 'gold')`;
    await sql`update posts set first_seen = now() - interval '31 days' where pid = 1001`;
    await sql`update hot_replies set first_seen = now() - interval '31 days' where pid = 1001`;
    await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = 100`;
    await purgeExpired(db, NOW, GLOSSARY.version);
    const [p] = await sql`select own_text from posts where pid = 1001`;
    expect(p).toEqual({ own_text: null });
    expect(await sql`select count(*)::int as n, count(why)::int as why from classifications where pid = 1001`).toEqual([{ n: 2, why: 0 }]);
    const [other] = await sql`select own_text from posts where pid = 1003 limit 1`;
    expect(other!.own_text).toBe("BLG 一般");
    expect(await sql`select 1 from thread_fields where tid = 100 and (value is not null or uid is not null)`).toHaveLength(0);
    expect(await sql`select text from hot_replies where pid = 1001 and text is not null`).toHaveLength(0);
    expect(await sql`select glossary_ver from skipped_replies where pid = 6001`).toEqual([{ glossary_ver: GLOSSARY.version }]);
    await observe(A.token, [{ ...HOT_THREAD, replies: [] }]);
    const [title] = await sql`select value from thread_fields where tid = 100 and field = 'subject' and value is not null`;
    expect(title!.value).toBe("BLG 稳了");
  });

  it("classifiers hot replies under a new title that still has text, even when the old one was seen by more installs", async () => {
    const r = [reply(8001, 981, 1, "BLG 加油"), reply(8002, 982, 2, "TES 加油")];
    const old = thread(800, 479, "BLG 稳了", r);
    for (let i = 0; i < 4; i++) await observe(issueToken(config.secret).token, [old]);
    await sql`update thread_fields set value = null where tid = 800`; // purged before it was ever classified
    const renamed = thread(800, 479, "TES 稳了", r, r.map(boxed));
    for (const t of [A, B]) await observe(t.token, [renamed]);
    while ((await worker.runOnce()) > 0);
    const [row] = await sql`select count(*)::int as n from hot_classifications h join thread_fields f
      on f.tid = h.tid and f.field = 'subject' and f.content_hash = h.subject_hash where h.tid = 800 and f.value = 'TES 稳了'`;
    expect(row!.n).toBe(2);
  });

  it("classifiers hot replies under a title that reached quorum, not under a newer one a single reader saw", async () => {
    const seed = issueToken(config.secret);
    const trusted = { n: config.quorum.n, trusted: [seed.install] };
    const r = [reply(11001, 1101, 1, "BLG 加油"), reply(11002, 1102, 2, "TES 加油")];
    await observe(seed.token, [thread(1100, 479, "BLG 稳了", r, r.map(boxed))]);
    await observe(A.token, [thread(1100, 479, "TES 稳了", r, r.map(boxed))]);
    const seedWorker = newWorker({ quorum: trusted });
    while ((await seedWorker.runOnce()) > 0);
    const [row] = await sql`select count(*)::int as n from hot_classifications h join thread_fields f
      on f.tid = h.tid and f.field = 'subject' and f.content_hash = h.subject_hash where h.tid = 1100 and f.value = 'BLG 稳了'`;
    expect(row!.n).toBe(2);
  });

  it("settles a hot reply whose text is gone as 申请中译中 when the title changes again", async () => {
    const retitled = { ...HOT_THREAD, subject: "JDG 稳了", replies: [] };
    for (let i = 0; i < 5; i++) await observe(issueToken(config.secret).token, [retitled]);
    classifier.requests.length = 0;
    while ((await worker.runOnce()) > 0);
    expect(asked("hot")).not.toContain("Wei 太强了"); // purged: cannot be asked again
    expect((await hot()).hot.find((r) => r.pid === 1001)).toMatchObject({ classified: true, toward_op: null, side: null });
  });

  it("lets a trusted seed install reach quorum alone, without outweighing readers, until its id is removed", async () => {
    const seed = issueToken(config.secret);
    const trusted = { n: config.quorum.n, trusted: [seed.install] };
    const strong = reply(7001, 971, 1, "Wei 是真的强");
    const seeded = thread(700, 479, "Wei 稳了", [strong], [boxed(strong)]);
    await observe(seed.token, [seeded]);
    const counted = async (quorum: typeof trusted) => (await replyRows(db, quorum, NOW - 86400, glossary.version)).filter((r) => r.pid === 7001).length;
    expect(await counted(config.quorum)).toBe(0);
    expect(await confirmedPids(db, [7001], config.quorum)).toEqual(new Set());
    expect(await confirmedPids(db, [7001], trusted)).toEqual(new Set([7001]));

    classifier.requests.length = 0;
    const seedWorker = newWorker({ quorum: trusted });
    while ((await seedWorker.runOnce()) > 0);
    expect(asked("reply").filter((t) => t === "Wei 是真的强")).toHaveLength(1);
    expect(classifier.requests.some((r) => r.kind === "title")).toBe(true);
    expect(await counted(trusted)).toBe(1);
    expect(await counted({ ...trusted, trusted: [] })).toBe(0);

    // Two readers who saw the reply after an edit outweigh the seed's older version.
    const edited = thread(700, 479, "Wei 稳了", [reply(7001, 971, 1, "Wei 是真的强，但 BLG 一般")]);
    await observe(A.token, [edited]);
    await observe(B.token, [edited]);
    const chosen = (await replyRows(db, trusted, NOW - 86400, glossary.version)).find((r) => r.pid === 7001);
    expect(chosen!.textHash).toBe(createHash("sha256").update("Wei 是真的强，但 BLG 一般").digest("hex"));
  });

  const wordsRoute = "/v1/users/words";
  const reader = issueReadToken(config.secret, NOW, "web").token;
  const readWords = async (uid: number, server = app) => UserWords.parse(await (await call(server, wordsRoute, reader, { uid })).json());

  it("serves only winning replies on published cards and drops excerpts even before the hourly purge", async () => {
    const uid = 1501;
    const batch = [thread(1500, 479, "打野", [
      reply(15001, uid, 1, "Reply to + by [测试]\n> 上路\n🌱BLG[图片]blg", { quoted: { pid: null, uid: null, text: "下路" } }),
      reply(15002, uid, 2, "中单 BLG", { postdate: NOW - 7200 }),
      reply(15003, uid, 3, "路过"),
      reply(15004, uid, 4, "[图片][s:ac:偷笑]", { image_only: true }),
      reply(15005, uid, 5, "上单", { postdate: NOW - MAX_AGE_SEC - 1 }),
    ], [boxed(reply(15006, uid, 6, "上路"))])];
    const empty = { replies: 0, words: [], posts: [] };
    const extract = () => extractWords(db, config.quorum, vocab, NOW);
    expect((await call(app, wordsRoute, A.token, { uid })).status).toBe(401);
    expect((await call(app, wordsRoute, reader, { uid: -1 })).status).toBe(400);
    await observe(A.token, batch);
    await observe(B.token, batch);
    await observe(C.token, [thread(1500, 479, "打野", [reply(15007, uid, 7, "打野")])]);
    await extract();
    expect(await readWords(uid)).toEqual(empty);
    await generate();
    const res = await call(app, wordsRoute, reader, { uid }, { origin: config.webOrigins[0]! });
    expect(res.headers.get("access-control-allow-origin")).toBe(config.webOrigins[0]);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(await res.json()).toEqual({
      replies: 3,
      words: [{ text: "BLG", kind: "name", n: 2, posts: [0, 1] }, { text: "中单", kind: "game", n: 1, posts: [1] }],
      posts: [
        { pid: 15001, tid: 1500, posted_at: NOW - 3600, excerpts: [{ text: "🌱BLG blg", marks: [[2, 5, 0], [6, 9, 0]] }] },
        { pid: 15002, tid: 1500, posted_at: NOW - 7200, excerpts: [{ text: "中单 BLG", marks: [[0, 2, 1], [3, 6, 0]] }] },
      ],
    });
    await sql`update posts set first_seen = now() - interval '31 days' where pid = 15001`;
    expect((await readWords(uid)).posts[0]!.excerpts).toEqual([]);
    await purgeExpired(db, NOW, glossary.version);
    const changed = vocabulary({ ...GLOSSARY, forms: GLOSSARY.forms.filter((f) => f.form !== "blg") });
    const updated = createApp({ db, config, tables, glossary, vocab: changed });
    const refreshed = await readWords(uid, updated);
    expect(refreshed.words).toMatchObject([{ text: "BLG", posts: [0] }, { text: "中单", posts: [1] }]);
    await extractWords(db, config.quorum, changed, NOW);
    await sql`update posts set first_seen = now() - interval '31 days' where pid = 15002`;
    expect((await readWords(uid, updated)).words).toEqual(refreshed.words);
    for (const t of [A, B, C]) {
      await observe(t.token, [thread(1500, 479, "打野", [reply(15001, 1502, 1, "上单"), reply(15002, uid, 2, "上路")])]);
    }
    expect(await readWords(uid)).toEqual({ replies: 1, words: [], posts: [] });
    await extract();
    expect((await readWords(uid)).words.map((w) => w.text)).toEqual(["上路"]);
  });

  it("marks distinct spellings by their full-count rank and returns only their newest posts", async () => {
    const uid = 1504;
    const recent = Array.from({ length: 20 }, (_, i) => i);
    const batch = [thread(1504, 479, "测试", [
      ...recent.map((i) => reply(15100 + i, uid, i + 1, "青团 blg、青团BLG", { postdate: NOW - 60 - i })),
      reply(15150, uid, 21, "青团blg", { postdate: NOW - 3600 }),
      reply(15151, uid, 22, "青团blg 上单", { postdate: NOW - 7200 }),
    ])];
    for (const t of [A, B]) await observe(t.token, batch);
    await generate();
    await extractWords(db, config.quorum, vocab, NOW);
    const result = await readWords(uid);
    expect(result.replies).toBe(22);
    expect(result.words).toMatchObject([
      { text: "青团blg", n: 22, posts: recent },
      { text: "青团 blg", n: 20, posts: recent },
      { text: "上单", n: 1, posts: [20] },
    ]);
    expect(result.posts.map((p) => p.pid)).toEqual([...recent.map((i) => 15100 + i), 15151]);
    expect(result.posts[0]!.excerpts[0]!.marks).toEqual([[0, 6, 1], [7, 12, 0]]);
  });

  it("hides words immediately and restores both old and newly indexed replies after expiry", async () => {
    const uid = 1503;
    const index = async (pid: number, text: string) => {
      for (const t of [A, B]) await observe(t.token, [thread(pid, 479, "测试", [reply(pid, uid, 1, text)])]);
      await generate();
      await extractWords(db, config.quorum, vocab, NOW);
    };
    await index(15031, "上单");
    await sql`update posts set first_seen = now() - interval '31 days' where pid = 15031`;
    await purgeExpired(db, NOW, glossary.version);
    expect((await readWords(uid)).replies).toBe(1);
    expect((await call(app, "/v1/optout", A.token, { uid })).status).toBe(204);
    expect(await readWords(uid)).toEqual({ replies: 0, words: [], posts: [] });
    await index(15032, "打野");
    await sql`update optouts set expires_at = now() - interval '1 minute' where uid = ${uid}`;
    await generate();
    expect((await readWords(uid)).words.map((w) => w.text)).toEqual(["打野", "上单"]);
  });

  const frozenSample = async (pid: number) => {
    const gold = await (await op("GET", "/gold")).json() as { items: { pid: number; item: Slice }[] };
    return gold.items.find(i => i.pid === pid)?.item;
  };
  const checkSamples = async (...items: Slice[]) => {
    const res = await op("POST", "/optouts", { uids: items.flatMap(sliceAuthors), contexts: items.map(sliceContext) });
    expect(res.status).toBe(200);
    return res.json();
  };

  it.each([
    [1600, "quote", "later"], [1601, "opening post", "later"], [1602, "quote", "first"],
    [1603, "opening post", "first"], [1604, "opening post", "concurrent"], [1605, "quote", "concurrent"],
    [1606, "hot", "later"], [1607, "hot", "first"], [1608, "hot", "concurrent"],
    [1609, "other quote", "later"], [1612, "other quote", "first"], [1613, "other quote", "concurrent"],
  ] as const)("checks later attributions on frozen samples: %i %s, withdrawal %s", async (tid, kind, order) => {
    const pid = tid * 10;
    const row = reply(pid, pid + 1, 1, "BLG 加油", { quoted: { pid: pid + 2, uid: pid + 3, text: "引用", images: [] } });
    const page = thread(tid, 479, "测试", [row]);
    for (const t of [A, B]) await observe(t.token, [page]);
    const { slice } = await (await op("GET", `/replies/${pid}`)).json() as { slice: Slice };
    const contentHash = slice.floors[0]!.target!.contentHash;
    const label = { source: "random" as const, by: "tester", stances: [] };
    expect(await (await op("PUT", `/overrides/${pid}`, { ...label, content_hash: contentHash })).json()).toMatchObject({ frozen: true });
    const uid = pid + 4;
    const saved = (await frozenSample(pid))!;
    const source = reply(pid + 2, uid, 1, "引用");
    const later = kind === "opening post" ? { ...page, op_uid: uid }
      : kind === "other quote" ? thread(pid, 479, "别处", [reply(pid + 5, pid + 6, 1, "转引", { quoted: { ...row.quoted!, uid } })])
      : kind === "hot" ? { ...page, hot: [boxed(source)] } : thread(pid, 479, "另一个帖子", [source]);
    const withdraw = () => optOut(db, uid, NOW + 86400);
    if (order === "first") await withdraw();
    const [report] = await Promise.all([observe(C.token, [later]), order === "concurrent" && withdraw()]);
    expect(report.status).toBe(202);
    if (order === "later") await withdraw();
    const uids = sliceAuthors(slice);
    expect(await checkSamples(slice, saved)).toEqual({ opted_out: [], withdrawn: [0, 1] });
    const live = (await (await op("GET", `/replies/${pid}`)).json() as { slice: Slice }).slice;
    if (kind === "opening post") expect(live.opExcerpt).toBeNull();
    else expect(live.floors.find(f => f.target)!.quote).toBeNull();
    expect(await frozenSample(pid)).toBeUndefined();
    expect(await sql`select item, item_uids, stances from overrides where pid = ${pid}`).toEqual([{ item: null, item_uids: null, stances: [] }]);
    expect(await withFrozenItems(db, tx => saveOverride(tx, { ...label, pid, contentHash, uid: row.uid, item: slice, itemUids: uids }))).toBe(false);
    await sql`update optouts set expires_at = now() - interval '1 minute' where uid = ${uid}`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await frozenSample(pid)).toBeUndefined();
    expect(await checkSamples(saved)).toEqual({ opted_out: [], withdrawn: [0] });
  });

  it.each([
    [1660, "active withdrawal"], [1661, "later withdrawal"], [1662, "original author after expiry"], [1663, "fresh label"],
  ] as const)("withholds an unmatched opening without an excerpt until a withdrawal is identified or the sample is replaced: %i %s", async (tid, scenario) => {
    const pid = tid * 10;
    const page = { ...thread(tid, 479, "测试", [
      reply(pid, pid + 1, 1, "BLG 加油[图片]", { images: ["https://img.nga.178.com/attachments/example.jpg"] }),
    ]), op_uid: pid + 2 };
    for (const t of [A, B]) await observe(t.token, [page]);
    const read = async () => ((await (await op("GET", `/replies/${pid}`)).json()) as { slice: Slice }).slice;
    const slice = await read();
    const label = { source: "case", by: "tester", purpose: "attack", stances: [], content_hash: slice.floors[0]!.target!.contentHash };
    expect(await (await op("PUT", `/overrides/${pid}`, label)).json()).toMatchObject({ frozen: true });
    const saved = (await frozenSample(pid))!;
    const stored = async () => (await sql`select purpose, item, item_uids from overrides where pid = ${pid}`)[0]!;
    const original = await stored();
    const held = { ...original, item: { ...slice, openingUnverified: true } };
    const erased = { purpose: "attack", item: null, item_uids: null };
    const empty = { ...page, op_excerpt: "", replies: [] };
    expect((await observe(C.token, [empty])).status).toBe(202);
    expect(await frozenSample(pid)).toEqual(saved);
    const expire = async () => {
      await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = ${tid}`;
      await purgeExpired(db, NOW, glossary.version);
    };
    const active = scenario === "active withdrawal";
    if (active) await optOut(db, tid, NOW + 86400);
    if (scenario === "original author after expiry") await expire();
    const report = scenario === "original author after expiry" ? empty : { ...empty, op_uid: tid };
    expect((await observe(C.token, [report])).status).toBe(202);
    expect(await stored()).toEqual(active ? erased : held);
    expect(await frozenSample(pid)).toBeUndefined();
    expect(await checkSamples(slice, saved)).toMatchObject({ withdrawn: [0, 1] });
    expect((await op("PUT", `/overrides/${pid}`, { ...label, item: slice })).status).toBe(409);
    expect(await (await op("PUT", `/overrides/${pid}`, label)).json()).toMatchObject({ frozen: false });
    expect(await sql`select uid from thread_fields where tid = ${tid} and uid = ${tid}`).toHaveLength(0);
    await expire();
    expect(await stored()).toEqual(active ? erased : held);
    expect(await checkSamples(saved)).toMatchObject({ withdrawn: [0] });
    expect(await sql`select uid from thread_fields where tid = ${tid} and observers = '{}'`).toHaveLength(0);
    if (scenario === "later withdrawal") {
      await optOut(db, tid, NOW + 86400);
      expect(await stored()).toEqual(held);
      expect((await observe(C.token, [report])).status).toBe(202);
      expect(await stored()).toEqual(erased);
    } else if (scenario === "original author after expiry") {
      await optOut(db, page.op_uid, NOW + 86400);
      expect(await stored()).toEqual(erased);
    } else if (scenario === "fresh label") {
      expect((await observe(A.token, [page])).status).toBe(202);
      expect(await frozenSample(pid)).toBeUndefined();
      const item = await read();
      expect(await (await op("PUT", `/overrides/${pid}`, { ...label, item })).json()).toMatchObject({ frozen: true });
      expect(await stored()).toEqual(original);
      expect(await checkSamples(saved, (await frozenSample(pid))!)).toMatchObject({ withdrawn: [0] });
    }
  });

  it("reconciles a legacy withdrawal before deleting it without rejecting a later attribution", async () => {
    for (const tid of [1670, 1671]) {
      const pid = tid * 10;
      const page = thread(tid, 479, "测试", [reply(pid, pid + 1, 1, "BLG 加油", { quoted: { pid: pid + 2, uid: pid + 3, text: "引用", images: [] } })]);
      for (const t of [A, B]) await observe(t.token, [page]);
      const { slice } = await (await op("GET", `/replies/${pid}`)).json() as { slice: Slice };
      const body = { source: "random", by: "tester", purpose: "attack", stances: [], content_hash: slice.floors[0]!.target!.contentHash };
      expect(await (await op("PUT", `/overrides/${pid}`, body)).json()).toMatchObject({ frozen: true });
      await observe(C.token, [thread(pid, 479, "测试", [reply(pid + 2, 1679, 1, "引用")])]);
    }
    // Both samples predate expiry. Only the first had a known link while the withdrawal was active.
    await sql`update posts set first_seen = now() - interval '2 hours' where pid in (16700,16702,16710)`;
    await sql`update overrides set updated_at = now() - interval '2 hours' where pid in (16700,16710)`;
    await sql`insert into optouts (uid, expires_at) values (1679, now() - interval '1 minute')`;
    expect(await frozenSample(16700)).toBeUndefined();
    const control = (await frozenSample(16710))!;
    expect(control).toBeDefined();
    await purgeExpired(db, NOW, glossary.version);
    expect(await sql`select uid from optouts where uid = 1679`).toHaveLength(0);
    expect(await sql`select purpose, item, item_uids from overrides where pid = 16700`).toEqual([{ purpose: "attack", item: null, item_uids: null }]);
    expect(await frozenSample(16710)).toEqual(control);
  });

  it.each(["after expiry", "still known"])("keeps a sample while the opening report does not require erasure: %s", async scenario => {
    const tid = scenario === "after expiry" ? 1680 : 1681;
    const pid = tid * 10;
    const page = thread(tid, 479, "测试", [reply(pid, pid + 1, 1, "BLG 加油")]);
    for (const t of [A, B]) await observe(t.token, [page]);
    const { slice } = await (await op("GET", `/replies/${pid}`)).json() as { slice: Slice };
    const body = { source: "random", by: "tester", stances: [], content_hash: slice.floors[0]!.target!.contentHash };
    expect(await (await op("PUT", `/overrides/${pid}`, body)).json()).toMatchObject({ frozen: true });
    await sql`update overrides set updated_at = now() - interval '2 hours' where pid = ${pid}`;
    const saved = (await frozenSample(pid))!;
    const report = { ...page, op_uid: tid };
    if (scenario === "after expiry") {
      await sql`insert into optouts (uid, expires_at) values (${tid}, now() - interval '1 minute')`;
    } else {
      expect((await observe(C.token, [report])).status).toBe(202);
      await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = ${tid} and uid = ${tid}`;
    }
    expect((await observe(C.token, [{ ...report, op_excerpt: "另一个版本" }])).status).toBe(202);
    await purgeExpired(db, NOW, glossary.version);
    expect(await sql`select uid from thread_fields where tid = ${tid} and uid = ${tid}`).toEqual([{ uid: String(tid) }]);
    expect(await checkSamples(saved)).toEqual({ opted_out: [], withdrawn: [] });
    expect(await frozenSample(pid)).toEqual(saved);
    await optOut(db, tid, NOW + 86400);
    expect(await frozenSample(pid)).toBeUndefined();
  });

  it("withholds a frozen sample without erasing it when a later opening author can no longer be identified", async () => {
    const pages = [1620, 1621].map(tid => thread(tid, 479, "测试", [
      reply(tid * 10, tid + 10, 1, "BLG 加油[图片]", { images: ["https://img.nga.178.com/attachments/mon_202612/01/example.jpg"] }),
    ]));
    for (const t of [A, B]) expect((await observe(t.token, pages)).status).toBe(202);
    const label = async (pid: number) => {
      const { slice } = await (await op("GET", `/replies/${pid}`)).json() as { slice: Slice };
      const body = { source: "case", by: "tester", stances: [], purpose: "attack", content_hash: slice.floors[0]!.target!.contentHash, item: slice };
      expect(await (await op("PUT", `/overrides/${pid}`, body)).json()).toMatchObject({ frozen: true });
      return body;
    };
    const original = await label(16200);
    const stale = (await frozenSample(16200))!;
    await label(16200);
    await label(16210);
    const saved = (await frozenSample(16200))!;
    const control = (await frozenSample(16210))!;
    expect(await checkSamples(saved, stale, control)).toMatchObject({ withdrawn: [1] });
    expect((await observe(C.token, [{ ...pages[0]!, op_uid: 1650 }])).status).toBe(202);
    expect((await op("PUT", "/overrides/16200", original)).status).toBe(409);
    const retained = () => sql`select purpose, item - 'openingUnverified' as original, item_uids, updated_at from overrides where pid = 16200`;
    const before = await retained();
    expect(before[0]!.original).toEqual(original.item);
    await sql`update thread_fields set last_seen = now() - interval '31 days' where tid in (1620, 1621)`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await sql`select uid from thread_fields where tid in (1620, 1621) and uid is not null`).toHaveLength(0);
    expect(await retained()).toEqual(before);
    expect(await checkSamples(saved, control)).toMatchObject({ withdrawn: [0] });
    expect(await frozenSample(16200)).toBeUndefined();
    expect(await frozenSample(16210)).toEqual(control);
    expect((await observe(C.token, [{ ...pages[0]!, op_uid: 1650, op_excerpt: "" }])).status).toBe(202);
    expect(await retained()).toEqual(before);
    const sent = classifier.requests.length;
    await expect(worker["ask"](saved, () => true)).rejects.toThrow();
    expect(classifier.requests).toHaveLength(sent);
    await purgeExpired(db, NOW, glossary.version);
    expect((await observe(A.token, [pages[0]!])).status).toBe(202);
    await optOut(db, 1650, NOW + 86400);
    expect(await retained()).toEqual(before);
    expect(await checkSamples(saved)).toMatchObject({ withdrawn: [0] });
    expect(await frozenSample(16200)).toBeUndefined();
    // A fresh report during withdrawal identifies the sample again.
    expect((await observe(C.token, [{ ...pages[0]!, op_uid: 1650 }])).status).toBe(202);
    expect(await sql`select purpose, item, item_uids from overrides where pid = 16200`).toEqual([{ purpose: "attack", item: null, item_uids: null }]);
  });

  it("checks PID zero bodies as opening text in both ordinary and hot replies", async () => {
    const page = thread(6820, 479, "测试主楼", [reply(0, 6821, 0, "主楼正文"), reply(68201, 6822, 1, "BLG 加油")],
      [boxed(reply(0, 6821, 0, "主楼热评")), boxed(reply(68203, 6823, 2, "普通热评"))]);
    const read = async () => ((await (await op("GET", "/replies/68201")).json()) as { slice: Slice }).slice;
    const initial = { ...page, op_uid: null, op_excerpt: "" };
    for (const t of [A, B]) expect((await observe(t.token, [initial])).status).toBe(202);
    const stale = await read();
    expect(stale.floors[0]!.pid).toBe(0);
    await optOut(db, 6824, NOW + 86400);
    expect((await observe(C.token, [{ ...page, op_uid: 6824 }])).status).toBe(202);
    expect(await checkSamples(stale)).toMatchObject({ withdrawn: [0] });
    expect((await read()).floors.map(f => f.pid)).toEqual([68201]);
    await worker.runOnce();
    expect(asked("hot")).toContain("普通热评");
    expect(asked("hot")).not.toContain("主楼热评");
    expect(classifier.requests.some(r => r.user.includes("主楼正文"))).toBe(false);
  });

  it.each(["first", "later", "unrelated"])("limits PID zero to the opening in its own thread: %s", async order => {
    const tid = order === "first" ? 1710 : order === "later" ? 1711 : 1712;
    const pid = tid * 10, uid = pid + 1;
    const quoted = { pid: 0, uid: null, text: "主楼原话", images: [] };
    const page = { ...thread(tid, 479, "测试", [reply(pid, uid, 1, "BLG 加油", { quoted })]), op_uid: tid };
    for (const t of [A, B]) expect((await observe(t.token, [page])).status).toBe(202);
    const read = async () => ((await (await op("GET", "/replies/" + pid)).json()) as { slice: Slice }).slice;
    const current = await read();
    expect(current.floors[0]!.quote?.uids).toEqual([tid]);
    const label = { source: "random", by: "tester", stances: [], content_hash: current.floors[0]!.target!.contentHash };
    expect(await (await op("PUT", "/overrides/" + pid, label)).json()).toMatchObject({ frozen: true });
    const saved = (await frozenSample(pid))!;
    const stale = { ...current, opUids: [], opExcerpt: null };
    const other = reply(pid + 2, pid + 3, 2, "转引", { quoted: { ...quoted, uid: pid + 4 } });
    const later = { ...thread(order === "unrelated" ? tid + 20 : tid, 479, "测试", [other]), op_uid: null, op_excerpt: "" };
    if (order === "first") await optOut(db, pid + 4, NOW + 86400);
    expect((await observe(C.token, [later])).status).toBe(202);
    if (order !== "first") await optOut(db, pid + 4, NOW + 86400);
    const live = await read();
    const keep = order === "unrelated";
    expect(live.floors[0]!.quote?.text ?? null).toBe(keep ? quoted.text : null);
    expect(live.opExcerpt).toBe(keep ? page.op_excerpt : null);
    expect(await checkSamples(stale, saved)).toMatchObject({ withdrawn: keep ? [] : [0, 1] });
    await sql`update optouts set expires_at = now() - interval '1 minute' where uid = ${pid + 4}`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await frozenSample(pid)).toEqual(keep ? saved : undefined);
    expect(await sql`select item is not null as kept, item_uids is not null as ids, stances from overrides where pid = ${pid}`)
      .toEqual([{ kept: keep, ids: keep, stances: [] }]);
  });

  it.each([false, true])("hides a quote without a UID after opening withdrawal, withdrawal first: %s", async first => {
    const tid = first ? 1720 : 1721, pid = tid * 10;
    const quoted = { pid: 0, uid: null, text: "楼主原话", images: [] };
    const page = { ...thread(tid, 479, "测试", [reply(pid, pid + 1, 1, "BLG 加油", { quoted })]), op_uid: tid };
    if (first) await optOut(db, tid, NOW + 86400);
    for (const t of [A, B]) expect((await observe(t.token, [page])).status).toBe(202);
    if (!first) await optOut(db, tid, NOW + 86400);
    const { slice } = await (await op("GET", "/replies/" + pid)).json() as { slice: Slice };
    expect(slice).toMatchObject({ opExcerpt: null, opUids: [], floors: [{ quote: null }] });
    await worker["ask"](slice, () => true);
    expect(classifier.requests.at(-1)!.user).not.toContain(quoted.text);
  });

  it("rejects live PID zero quotes across a late attribution and the opening text purge", async () => {
    const tid = 1730, pid = 17301;
    const quoted = { pid: 0, uid: null, text: "主楼原话", images: [] };
    const page = thread(tid, 479, "测试", [reply(pid, pid + 1, 1, "BLG 加油", { quoted })]);
    const read = async () => ((await (await op("GET", "/replies/" + pid)).json()) as { slice: Slice }).slice;
    for (const t of [A, B]) await observe(t.token, [{ ...page, op_uid: null, op_excerpt: "" }]);
    const old = await read();
    expect(old.floors[0]!.quote?.text).toBe(quoted.text);
    expect(sliceContext(old).tid).toBeNull();
    await optOut(db, tid, NOW + 86400);
    await observe(C.token, [{ ...page, op_uid: tid }]);
    expect(await checkSamples(old)).toEqual({ opted_out: [], withdrawn: [0] });
    expect((await read()).floors[0]!.quote).toBeNull();
    await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = ${tid} and field = 'op_excerpt'`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await sql`select uid from thread_fields where tid = ${tid} and field = 'op_excerpt'`).toEqual([{ uid: null }]);
    expect(await checkSamples(old)).toEqual({ opted_out: [], withdrawn: [0] });
    expect((await read()).floors[0]!.quote).toBeNull();
  });

  it.each([0, 1])("invalidates a delayed worker check after a sibling sees a withdrawal: %i", async slow => {
    const source = 16900 + slow * 100;
    const pages = [0, 1, 2].map(i => {
      const tid = source + i * 2;
      const quoted = i === 2 ? null : { pid: source, uid: source + 7, text: "引用", images: [] };
      return thread(tid, 479, "测试", [reply(tid * 10, tid + 10, 1, "BLG 加油", { quoted })]);
    });
    for (const t of [A, B]) await observe(t.token, pages);
    const samples = await Promise.all(pages.map(async page =>
      (await (await op("GET", `/replies/${page.tid * 10}`)).json() as { slice: Slice }).slice));
    const before = await spent();
    const sent = classifier.requests.length;
    let checked!: () => void, release!: () => void;
    const pending = new Promise<void>(resolve => { checked = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const queries = await import("../src/db/queries/installs.ts");
    const original = queries.withdrawnContexts;
    const delayed = vi.spyOn(queries, "withdrawnContexts").mockImplementationOnce(async (...args) => {
      const old = await original(...args);
      checked();
      await resume;
      return old;
    });
    onTestFinished(() => { delayed.mockRestore(); });
    const run = (i: number) => worker["ask"](samples[i]!, () => true).then(() => "sent", (e: Error) => e.constructor.name);
    const stale = run(slow);
    await pending;
    try {
      expect((await observe(C.token, [thread(source + 6, 479, "测试", [reply(source, source + 8, 1, "引用")])])).status).toBe(202);
      await optOut(db, source + 8, NOW + 86400);
      expect(await run(1 - slow)).toBe("AuthorOptedOut");
    } finally {
      release();
    }
    expect(await stale).toBe("AuthorOptedOut");
    expect(await run(2)).toBe("sent");
    expect(classifier.requests).toHaveLength(sent + 1);
    expect(await spent()).toBe(before + 1);
  });

  it.each(["withdrawnContexts", "optedOutAmong"] as const)("releases the unsent reservation if %s fails", async check => {
    const page = thread(1630, 479, "测试", [reply(16300, 1631, 1, "BLG 加油")]);
    for (const t of [A, B]) await observe(t.token, [page]);
    const { slice } = await (await op("GET", "/replies/16300")).json() as { slice: Slice };
    const before = await spent();
    const sent = classifier.requests.length;
    const query = vi.spyOn(await import("../src/db/queries/installs.ts"), check).mockRejectedValueOnce(new Error("attribution check failed"));
    onTestFinished(() => { query.mockRestore(); });
    await expect(worker["ask"](slice, () => true)).rejects.toThrow("attribution check failed");
    expect(classifier.requests).toHaveLength(sent);
    expect(await spent()).toBe(before);
  });

  it("keeps a frozen quote separate from a different version of its context floor", async () => {
    const quoting = (pid: number) => reply(16100, 1611, 1, "前文", { quoted: { pid, uid: 1612, text: "引用", images: [] } });
    const target = reply(16101, 1613, 2, "BLG 加油");
    for (const t of [A, B]) await observe(t.token, [thread(1610, 479, "测试", [quoting(16102), target])]);
    const { slice } = await (await op("GET", "/replies/16101")).json() as { slice: Slice };
    const content_hash = slice.floors.find(f => f.target)!.target!.contentHash;
    const label = { source: "random", by: "tester", stances: [], content_hash };
    expect(await (await op("PUT", "/overrides/16101", label)).json()).toMatchObject({ frozen: true });
    // The same context saved by an older server has no version hash.
    await sql`update overrides set item = item #- '{floors,0,quotingHash}' where pid = 16101`;
    await observe(C.token, [thread(1610, 479, "测试", [quoting(16103), reply(16103, 1614, 3, "另一个版本")])]);
    await optOut(db, 1614, NOW + 86400);
    const saved = (await frozenSample(16101))!;
    expect(saved.floors[0]!.quotingHash).toBeUndefined();
    expect(await checkSamples(slice, saved)).toMatchObject({ withdrawn: [] });
    expect(await sql`select item is not null as kept from overrides where pid = 16101`).toEqual([{ kept: true }]);
    await observe(C.token, [thread(1610, 479, "测试", [reply(16102, 1615, 4, "引用")])]);
    await optOut(db, 1615, NOW + 86400);
    expect(await checkSamples(slice, saved)).toMatchObject({ withdrawn: [0, 1] });
    expect(await sql`select item from overrides where pid = 16101`).toEqual([{ item: null }]);
  });

  it("does not revive PID zero quotes when the opening uncertainty expires", async () => {
    const pages = [1800, 1801].map(tid => ({
      ...thread(tid, 479, "测试", [reply(tid * 10, tid + 10, 1, "BLG 加油", { quoted: { pid: 0, uid: null, text: "主楼原话", images: [] } })]),
      op_uid: null, op_excerpt: "",
    }));
    for (const t of [A, B]) expect((await observe(t.token, pages)).status).toBe(202);
    const read = async (pid: number) => ((await (await op("GET", "/replies/" + pid)).json()) as { slice: Slice }).slice;
    const stale = await read(18000);
    expect(stale.floors[0]!.quote?.text).toBe("主楼原话");
    await observe(C.token, [{ ...pages[0]!, op_uid: 1800, replies: [] }]);
    await optOut(db, 1800, NOW + 86400);
    expect((await read(18000)).floors[0]!.quote).toBeNull();
    await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = 1800 and field = 'op_excerpt'`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await sql`select uid from thread_fields where tid = 1800 and field = 'op_excerpt'`).toHaveLength(0);
    expect(await checkSamples(stale, await read(18010))).toMatchObject({ withdrawn: [0] });
    const current = await read(18000);
    expect(current.floors[0]!.quote).toBeNull();
    await worker["ask"](current, () => true);
    expect(classifier.requests.at(-1)!.user).not.toContain("主楼原话");
    expect((await read(18010)).floors[0]!.quote?.text).toBe("主楼原话");
  });

  it.each(["empty", "purged"])("keeps a later opening author identifiable through a PID zero quote: %s", async scenario => {
    const tid = scenario === "empty" ? 1820 : 1821, pid = tid * 10;
    const page = thread(tid, 479, "测试", [reply(pid, tid + 10, 1, "BLG 加油")]);
    for (const t of [A, B]) await observe(t.token, [page]);
    const { slice } = await (await op("GET", "/replies/" + pid)).json() as { slice: Slice };
    const label = { source: "random", by: "tester", stances: [], content_hash: slice.floors[0]!.target!.contentHash };
    expect(await (await op("PUT", "/overrides/" + pid, label)).json()).toMatchObject({ frozen: true });
    const saved = (await frozenSample(pid))!;
    const later = reply(pid + 1, tid + 11, 2, "引用", { quoted: { pid: 0, uid: tid, text: "主楼", images: [] } });
    await observe(C.token, [{ ...page, replies: [later], op_uid: tid, op_excerpt: scenario === "empty" ? "" : "主楼" }]);
    await sql`update thread_fields set last_seen = now() - interval '31 days' where tid = ${tid} and uid = ${tid}`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await frozenSample(pid)).toEqual(saved);
    await optOut(db, tid, NOW + 86400);
    expect(await checkSamples(saved)).toMatchObject({ withdrawn: [0] });
    expect(await sql`select item, item_uids, stances from overrides where pid = ${pid}`).toEqual([{ item: null, item_uids: null, stances: [] }]);
  });

  it.each([false, true])("uses the body of a legacy context floor to distinguish earlier edits, purged: %s", async purge => {
    const tid = purge ? 1840 : 1841, pid = tid * 10;
    const quoting = (text: string, author: number) =>
      reply(pid, tid + 10, 1, text, { quoted: { pid: author * 100, uid: author, text: "", images: [] },
        ...(purge && { images: ["https://img.nga.178.com/attachments/mon_202612/01/a.jpg"] }) });
    await observe(C.token, [thread(tid, 479, "测试", [quoting("旧版", tid + 20)])]);
    const page = thread(tid, 479, "测试", [quoting("新版", tid + 30), reply(pid + 1, tid + 40, 2, "BLG 加油")]);
    for (const t of [A, B]) await observe(t.token, [page]);
    const { slice } = await (await op("GET", "/replies/" + (pid + 1))).json() as { slice: Slice };
    expect(slice.floors[0]!.text).toBe("新版");
    const label = { source: "random", by: "tester", stances: [], content_hash: slice.floors[1]!.target!.contentHash };
    expect(await (await op("PUT", "/overrides/" + (pid + 1), label)).json()).toMatchObject({ frozen: true });
    await sql`update overrides set item = item #- '{floors,0,quotingHash}' where pid = ${pid + 1}`;
    if (purge) {
      await sql`update posts set first_seen = now() - interval '31 days' where pid = ${pid}`;
      await purgeExpired(db, NOW, glossary.version);
    }
    await optOut(db, tid + 20, NOW + 86400);
    expect(await frozenSample(pid + 1)).toBeDefined();
    const linked = reply((tid + 30) * 100, tid + 31, 5, "补充");
    await observe(C.token, [thread(tid, 479, "测试", [linked])]);
    await optOut(db, tid + 31, NOW + 86400);
    expect(await frozenSample(pid + 1)).toBeUndefined();
  });

  it("rolls back the entire quote attribution when saving an opening fails", async () => {
    const { ingest } = await import("../src/observe.ts");
    const quoted = { pid: 0, uid: null, text: "主楼原话", images: [] };
    const r = reply(26000, 2601, 1, "BLG 加油", { quoted });
    const page = { ...thread(2600, 479, "测试", [r], [boxed(r)]), op_uid: 2602, op_excerpt: "" };
    await optOut(db, page.op_uid, NOW + 86400);
    await sql`alter table thread_fields add constraint fail_opening check (tid <> 2600 or field <> 'op_excerpt')`;
    try {
      await expect(ingest(db, A.install, { batch: [page] }, NOW, config.quorum)).rejects.toThrow();
      expect(await sql`select 1 from posts where tid = 2600 union all select 1 from hot_replies where tid = 2600`).toHaveLength(0);
    } finally {
      await sql`alter table thread_fields drop constraint fail_opening`;
    }
    for (const t of [A, B]) expect((await observe(t.token, [page])).status).toBe(202);
    const { slice } = await (await op("GET", "/replies/26000")).json() as { slice: Slice };
    expect(slice.floors[0]!.quote).toBeNull();
  });

  it.each(["first", "later", "empty"])("keeps the winning excerpt hidden after losing another opening author: %s", async order => {
    const tid = order === "first" ? 2610 : order === "later" ? 2611 : 2612;
    const pid = tid * 10;
    const page = thread(tid, 479, "测试", [reply(pid, pid + 1, 1, "BLG 加油")]);
    const read = async () => ((await (await op("GET", "/replies/" + pid)).json()) as { slice: Slice }).slice;
    for (const t of [A, B]) expect((await observe(t.token, [page])).status).toBe(202);
    const old = await read();
    expect(old.opExcerpt).toBe(page.op_excerpt);
    if (order === "first") await optOut(db, tid, NOW + 86400);
    expect((await observe(C.token, [{ ...page, replies: [], op_uid: tid, op_excerpt: order === "empty" ? "" : page.op_excerpt }])).status).toBe(202);
    if (order === "later") expect((await read()).opUids).toEqual([1, tid]);
    if (order !== "first") await optOut(db, tid, NOW + 86400);
    expect((await read()).opExcerpt).toBeNull();
    await sql`update thread_fields set last_seen = now() - interval '31 days'
      where tid = ${tid} and field = 'op_excerpt' and uid is distinct from 1`;
    await purgeExpired(db, NOW, glossary.version);
    expect(await sql`select 1 from thread_fields where tid = ${tid} and uid = ${tid}`).toHaveLength(0);
    if (order === "empty") {
      expect(await sql`select 1 from thread_fields where tid = ${tid} and field = 'op_excerpt' and (value is not null or uid is not null)`).toHaveLength(0);
    } else {
      expect((await observe(A.token, [page])).status).toBe(202);
    }
    expect(await checkSamples(old)).toMatchObject({ withdrawn: [0] });
    const current = await read();
    expect(current).toMatchObject({ opExcerpt: null, opUids: [] });
    const label = { source: "random", by: "tester", stances: [], content_hash: old.floors[0]!.target!.contentHash };
    expect(await (await op("PUT", "/overrides/" + pid, label)).json()).toMatchObject({ frozen: false });
    await worker["ask"](current, () => true);
    expect(classifier.requests.at(-1)!.user).not.toContain(page.op_excerpt);
  });

  it.each(["pairs", "manual"])("verifies saved readings against the database again after blind labeling: %s", { timeout: 15_000 }, async mode => {
    const live = new Glossary(loadGlossaryData());
    const api = createApp({ db, config: { ...config, operatorToken: OPERATOR_TOKEN }, tables, glossary: live, vocab });
    const start = mode === "pairs" ? 1750 : 1900;
    const pages = [start, start + 1, start + 2].map((tid, i) => ({
      ...thread(tid, 479, "测试", [reply(tid * 10, start + (i < 2 ? 10 : 11), 1, "前楼"), reply(tid * 10 + 1, tid + 20, 2, "BLG 加油")]),
      op_uid: tid,
    }));
    for (const t of [A, B]) expect((await observe(t.token, pages)).status).toBe(202);
    await newWorker({ glossary: live }).runOnce();
    const pairs = await Promise.all(pages.map(async ({ tid }) => {
      const pid = tid * 10 + 1;
      const { slice } = await (await call(api, "/op/v1/replies/" + pid, OPERATOR_TOKEN)).json() as { slice: Slice };
      const target = slice.floors.find(f => f.target)!.target!;
      return { pid, contentHash: target.contentHash, key: target.candidates[0]!.key, context: contextOf(slice, tid + 20), digest: digest(slice),
        a: { direction: 1, strength: 0.1 }, b: { direction: 1, strength: 0.9 } };
    }));
    const dir = mkdtempSync(join(tmpdir(), "lets-tag-readings-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, "readings.json");
    const own = new URL(url!);
    own.pathname = "/" + database;
    const { PGHOST, PGUSER, PGPORT } = process.env;
    const run = (args: string[], input: string) => spawnSync(process.execPath, args, {
      input, encoding: "utf8", timeout: 5000, cwd: join(import.meta.dirname, ".."),
      env: { DATABASE_URL: own.href, PGHOST, PGUSER, PGPORT, HOME: dir, TMPDIR: dir },
    });
    const uids = pages.map(p => p.tid + 20);
    let readings = JSON.stringify({ uids, comparison: { a: "s4", b: "s5", classifier: "test" }, pairs });
    if (mode === "manual") {
      const baseline = run(["scripts/audit.ts"], JSON.stringify({ uids }));
      expect(baseline.status, baseline.stderr).toBe(0);
      const rows = baseline.stdout.trim().split("\n").flatMap(line => JSON.parse(line).replies as { pid: number; version: string }[]);
      const changes = pairs.map(({ pid, key, digest }) => ({ pid, key, digest, version: rows.find(r => r.pid === pid)!.version, strength: 0.9 }));
      readings = JSON.stringify({ uids, changes });
    }
    writeFileSync(file, readings);
    const result = run(["scripts/audit.ts"], readings);
    expect(result.status, result.stderr).toBe(0);
    const judged = result.stdout.trim().split("\n").map(line => JSON.stringify({ ...JSON.parse(line), gold: [] }));
    const score = (lines: string[]) => run(["scripts/paired.ts", file], lines.join("\n"));
    const scored = score(judged);
    expect(scored.status, scored.stderr).toBe(0);
    for (const row of judged) {
      expect(JSON.parse(row)).toMatchObject({ a: { labels: [] }, b: { labels: [{ name: "BLG", dir: 1, tier: 2 }] } });
    }
    expect(JSON.parse(scored.stdout)).toMatchObject({
      groups: 2, rows: 3, controls: 0,
      a: { judged: 3, labeled: 0, supportPredicted: 0, sure: 0 },
      b: { judged: 3, labeled: 3, supportPredicted: 3, sure: 3 },
    });
    expect(score(judged.slice(1)).stderr).toContain("Changed comparison");
    const legacy = judged.map(line => JSON.stringify({ ...JSON.parse(line), readingsDigest: undefined }));
    expect(score(legacy).stderr).toContain("Changed comparison");
    await optOut(db, start + 10, NOW + 86400);
    for (const rejected of [run(["scripts/audit.ts"], readings), score(judged)]) {
      expect(rejected.status).toBe(1);
      expect(rejected.stderr).toContain("stale comparison context");
      expect(rejected.stdout).toBe("");
    }
  });
});
