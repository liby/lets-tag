// The operator's local classifier and correction tool, against a server's /op/v1 routes (server/src/op.ts):
//
//   node scripts/op.ts run --classifier gpt-6.2-sol@low [--scope pending|images|reclassify] [--authors 157]
//                          [--slices 40] [--jobs 4] [--no-images] [--max-usd 5]
//                                  classifies slices the server hands out and sends the answers back; with --scope
//                                  images a floor counts as done only once the model saw its pictures; --authors takes
//                                  only replies of that many most active authors (a cold start's share for Sol)
//   node scripts/op.ts show <pid>  a reply's versions (content hashes), classifications and override
//   node scripts/op.ts user <uid>  a user's card and the reports on it
//   node scripts/op.ts review      reported labels, labels resting on one floor, and replies two classifiers read both
//                                  ways
//   node scripts/op.ts override <pid> --content-hash <hash> [--stance t:blg=oppose[,p:wei=support]]
//                                  [--purpose attack] [--sarcasm true] [--note "…"] [--by name]
//                                  a person's reading of the reply version `show` printed, which no classifier
//                                  overwrites; give at least one of --stance, --purpose and --sarcasm
//   node scripts/op.ts override <pid> --delete <content_hash>
//   node scripts/op.ts gold sample --n 50 [--classified-by claude-haiku-5-5] > draw.jsonl
//                                  random replies to label; fill each line's "label" (stances by entity key, purpose,
//                                  sarcasm), leaving null what you cannot tell, such as what a picture you could not
//                                  open decides; then:
//   node scripts/op.ts gold submit draw.jsonl [--by name]
//                                  a line whose reply now shows a different slice is refused: draw it again
//   node scripts/op.ts eval [--classifier gpt-6.2-sol@low] [--target-strength] [--limit 100] [--jobs 4] [--no-images] [--max-usd 5]
//                                  scores every stored classification of the labeled set against the labels and, with
//                                  --classifier, runs that one on it (its first --limit replies, random ones before
//                                  correction cases) with the current prompt; prints gross misreads only: strong
//                                  stances a person reads the other way or as no stance, sarcasm and purpose
//                                  agreement, and how often a single reply would make a 实锤 label
//
// Reads LETS_TAG_SERVER and OPERATOR_TOKEN; inject the token from a secret manager, not typed into the shell. `gpt-*` classifiers run `codex exec` on the
// ChatGPT account it is signed in with; `claude-*` ones call the Anthropic API with ANTHROPIC_API_KEY and stop asking
// once what they could still spend would pass --max-usd (default 1). A slice is checked for authors who opted out right
// before it is sent. Output and draw files hold forum text: keep them out of the repository. `run` and `eval` exit 1
// when a floor got no answer the server or the labeled set could take.
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { IMAGE_TEXT } from "@lets-tag/shared";
import { SUSPECT_P } from "../src/aggregate.ts";
import { STANCE_OPTIONS, top, YES, type Override, type ReplyAnswers } from "../src/answers.ts";
import { askClaude, maxClaudeUsd } from "../src/claude.ts";
import { required } from "../src/config.ts";
import { floorPictures, parseReplies, PROMPT_VER, render, slicePictures } from "../src/prompt.ts";
import { MAX_EXCLUDE } from "../src/op.ts";
import { sliceAuthors, type Slice, type Target } from "../src/slice.ts";
import { digest, eligible, plan, readingOf, selection } from "./compare.ts";
import { pool } from "../src/worker.ts";

const run = promisify(execFile);

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    classifier: { type: "string" },
    scope: { type: "string", default: "pending" },
    slices: { type: "string", default: "40" },
    jobs: { type: "string", default: "4" },
    "no-images": { type: "boolean", default: false },
    "target-strength": { type: "boolean" },
    stance: { type: "string" },
    purpose: { type: "string" },
    sarcasm: { type: "string" },
    note: { type: "string" },
    by: { type: "string", default: "operator" },
    delete: { type: "string" },
    "content-hash": { type: "string" },
    n: { type: "string", default: "50" },
    "classified-by": { type: "string" },
    limit: { type: "string" },
    authors: { type: "string" },
    "max-usd": { type: "string", default: "1" },
  },
});

/** A count option's value: a whole number of at least 1, or the command stops before doing anything. */
function count(name: "slices" | "jobs" | "n" | "limit" | "authors"): number {
  const n = Number(opt[name]);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`--${name} takes a whole number of at least 1`);
  return n;
}

const [cmd, arg, arg2] = positionals;
if (opt["target-strength"] && (cmd !== "eval" || !opt.classifier))
  throw new Error("--target-strength requires eval --classifier");

const maxUsd = Number(opt["max-usd"]);
if (!(maxUsd > 0)) throw new Error("--max-usd takes a positive number of dollars");

const server = required("LETS_TAG_SERVER").replace(/\/$/, "");
const token = required("OPERATOR_TOKEN");

async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`${server}/op/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : null) as T;
}

/** NGA serves attachments under one path on either image host; the server stores the path. */
const PICTURE_HOST = "https://img.nga.178.com/attachments/";
/** Long side in pixels after conversion: enough to read a screenshot, small enough to keep requests light. */
const PICTURE_MAX_PX = 1600;

/**
 * The slice's pictures as local JPEG files, in prompt.ts numbering; a picture that cannot be fetched is left out of
 * `attached`.
 */
async function fetchPictures(s: Slice, dir: string): Promise<{ attached: string[]; files: string[] }> {
  const attached: string[] = [];
  const files: string[] = [];
  for (const [i, path] of slicePictures(s).entries()) {
    try {
      const res = await fetch(PICTURE_HOST + path, { signal: AbortSignal.timeout(30_000) });
      if (!res.ok) continue;
      const raw = join(dir, `raw${i}`);
      const out = join(dir, `p${i}.jpg`);
      writeFileSync(raw, Buffer.from(await res.arrayBuffer()));
      await run("sips", ["-s", "format", "jpeg", "-Z", String(PICTURE_MAX_PX), raw, "--out", out]);
      attached.push(path);
      files.push(out);
    } catch {
      // Classified without it; the classification then does not count as having seen the reply's pictures.
    }
  }
  return { attached, files };
}

interface Asked {
  output: unknown;
  model: string;
  attached: string[] | null;
}

/**
 * The model reads forum text, so `codex` gets only what it needs to run and reach its account, and none of the
 * credentials this process or the shell around it holds.
 */
const CODEX_ENV = ["HOME", "PATH", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "CODEX_HOME", "SSL_CERT_FILE", "NODE_EXTRA_CA_CERTS"];
const PROXY_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"].flatMap((k) => [k, k.toLowerCase()]);
const modelEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => CODEX_ENV.includes(k) || PROXY_ENV.includes(k)));

/** Targets whose own or quoted pictures could not all be fetched; the slice's other targets were not asked either. */
class MissingPictures extends Error {
  readonly targets: Target[];
  constructor(targets: Target[]) {
    super(`pictures of ${targets.map((t) => t.pid).join(", ")} could not be fetched`);
    this.targets = targets;
  }
}

/** Asking would let this run's Anthropic spend pass --max-usd. */
class OverBudget extends Error {}

/** Dollars paid, and held back for requests in flight at their most expensive, against --max-usd. */
const spend = { paid: 0, held: 0 };

/** Someone the slice shows opted out after the server handed it out; the server leaves them out next time. */
class AuthorOptedOut extends Error {}

/** Throws AuthorOptedOut when anyone `s` shows has opted out: checked last before the slice leaves this machine. */
async function checkAuthors(s: Slice): Promise<void> {
  const { opted_out } = await api<{ opted_out: number[] }>("POST", "/optouts", { uids: sliceAuthors(s) });
  if (opted_out.length) throw new AuthorOptedOut("an author in the slice opted out");
}

/**
 * One slice through `classifier`: `gpt-<model>@<effort>` via `codex exec`, or a `claude-*` model via the Anthropic API.
 * With `targetPictures`, a slice whose targets' pictures cannot all be fetched is not asked: the answer could not count
 * as seeing them. Pictures of context floors are attached when they can be.
 */
async function ask(classifier: string, s: Slice, images: boolean, targetPictures = false, targetStrength = opt["target-strength"]): Promise<Asked> {
  const [model, effort] = classifier.split("@");
  const claude = !!model?.startsWith("claude-") && !effort;
  if (!model || (!claude && !(model.startsWith("gpt-") && effort))) throw new Error(`no runner for ${classifier}`);
  const dir = mkdtempSync(join(tmpdir(), "lets-tag-classify-"));
  try {
    const pics = images && slicePictures(s).length ? await fetchPictures(s, dir) : { attached: [], files: [] };
    const attached = images ? pics.attached : null;
    if (targetPictures) {
      const missing = s.floors.flatMap((f) => (f.target && floorPictures(f).some((p) => !pics.attached.includes(p)) ? [f.target] : []));
      if (missing.length) throw new MissingPictures(missing);
    }
    await checkAuthors(s);
    const r = render(s, attached);
    if (targetStrength) r.system += `\n判断 strong 时，逐个对象看作者把多强的感情放在它身上。对整件事的兴奋、对发言人的恼火、引文里的情绪，都不能直接分给每个被提到的人。多人并列时，若作者明确骂了每个人，分别计入。反讽和间接辩护也可以有明确方向，方向明确本身不代表感情强烈。`;
    if (claude) {
      const most = maxClaudeUsd(model, r, pics.files.length);
      if (spend.paid + spend.held + most > maxUsd) throw new OverBudget(`--max-usd ${maxUsd} reached: $${spend.paid.toFixed(2)} paid`);
      spend.held += most;
      try {
        const pictures = pics.files.map((f) => ({ mediaType: "image/jpeg" as const, base64: readFileSync(f).toString("base64") }));
        const a = await askClaude(required("ANTHROPIC_API_KEY"), model, r, pictures);
        spend.paid += a.usage.usd;
        return { output: a.output, model: a.model, attached };
      } finally {
        spend.held -= most;
      }
    }
    writeFileSync(join(dir, "schema.json"), JSON.stringify(r.schema));
    const prompt = `${r.system}\n\n输入：\n${r.user}\n\n按输出格式回答，不要做别的事。`;
    const args = ["exec", "-m", model, "-c", `model_reasoning_effort="${effort}"`, "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only"];
    args.push("-C", dir, "-c", `projects={${JSON.stringify(realpathSync(dir))}={trust_level="trusted"}}`, "--output-schema", join(dir, "schema.json"), "-o", join(dir, "out.json"));
    if (pics.files.length) args.push("-i", pics.files.join(","));
    await new Promise<void>((ok, fail) => {
      const child = execFile("codex", [...args, "-"], { env: modelEnv, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 }, (e) => (e ? fail(e) : ok()));
      child.stdin!.on("error", () => {}); // a child that never started fails through the callback
      child.stdin!.end(prompt);
    });
    return { output: JSON.parse(readFileSync(join(dir, "out.json"), "utf8")), model, attached };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function runClassifier(classifier: string): Promise<void> {
  const want = count("slices");
  const jobs = count("jobs");
  const authors = opt.authors === undefined ? undefined : count("authors");
  const images = opt.scope === "images";
  let sent = 0;
  const floors = { stored: 0, unseen: 0, refused: 0, failed: 0, withdrawn: 0, unasked: 0 };
  // A target stays in the queue after a failure or an answer that saw no picture; the server is told not to hand it out
  // again this run, so the run moves on to other work. A stored classification takes a target out of the queue itself.
  const tried = new Map<string, [number, string]>();
  const key = (t: Target) => `${t.pid}:${t.contentHash}`;
  const targetsOf = (s: Slice) => s.floors.flatMap((f) => (f.target ? [f.target] : []));
  const done = (ts: Target[]) => ts.forEach((t) => tried.set(key(t), [t.pid, t.contentHash]));
  // Each job takes the next slice as soon as it is free instead of waiting for a whole request's slices to finish, so
  // one slow answer leaves no job idle. Slices handed out and not finished yet are left out of the next request too.
  const handedOut = new Map<string, [number, string]>();
  const queue: Slice[] = [];
  let drained = false;
  let fetching: Promise<void> | undefined;
  const fetchMore = async () => {
    if (tried.size + handedOut.size > MAX_EXCLUDE) {
      console.error(`stopping: ${tried.size} floors this run could not finish, more than one request can leave out`);
      drained = true;
      return;
    }
    const exclude = [...tried.values(), ...handedOut.values()];
    const work = await api<{ prompt_ver: string; slices: Slice[] }>("POST", "/work", { classifier, scope: opt.scope, limit: Math.min(want - sent, jobs, 10), exclude, authors });
    if (work.prompt_ver !== PROMPT_VER) throw new Error(`the server asks prompt ${work.prompt_ver}, this checkout has ${PROMPT_VER}: update one of them`);
    if (work.slices.length === 0) drained = true;
    for (const s of work.slices) for (const t of targetsOf(s)) handedOut.set(key(t), [t.pid, t.contentHash]);
    queue.push(...work.slices);
    sent += work.slices.length;
  };
  const next = async (): Promise<Slice | undefined> => {
    while (queue.length === 0) {
      if (drained || sent >= want) return undefined;
      fetching ??= fetchMore().finally(() => (fetching = undefined));
      await fetching;
    }
    return queue.shift();
  };
  const classify = async (s: Slice) => {
    const targets = targetsOf(s);
    try {
      const a = await ask(classifier, s, !opt["no-images"], images);
      const { results } = await api<{ results: { pid: number; ok: boolean; reason?: string; images_seen?: boolean }[] }>("POST", "/classifications", {
        classifier,
        prompt_ver: PROMPT_VER,
        model: a.model,
        attached: a.attached,
        slice: s,
        output: a.output,
      });
      const bad = results.filter((r) => !r.ok);
      // In the images queue a floor is done only once a classifier saw its pictures.
      const unseen = images ? results.filter((r) => r.ok && !r.images_seen).length : 0;
      const finished = new Set(results.filter((r) => r.ok && (!images || r.images_seen)).map((r) => r.pid));
      done(targets.filter((t) => !finished.has(t.pid)));
      floors.stored += results.length - bad.length - unseen;
      floors.unseen += unseen;
      floors.refused += bad.length;
      console.error(`tid ${s.tid}: ${results.length - bad.length} classified of ${targets.length}${unseen ? `, ${unseen} without seeing the pictures` : ""}${bad.length ? `; ${bad.map((b) => `${b.pid} ${b.reason}`).join(", ")}` : ""}`);
    } catch (e) {
      // Only the targets missing pictures are done for this run; the slice's others come back in another slice.
      const given = e instanceof MissingPictures ? e.targets : targets;
      done(given);
      if (e instanceof AuthorOptedOut) floors.withdrawn += given.length;
      else if (e instanceof OverBudget) {
        floors.unasked += given.length;
        drained = true;
      } else floors.failed += given.length;
      console.error(`tid ${s.tid}: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      for (const t of targets) handedOut.delete(key(t));
    }
  };
  await Promise.all(
    Array.from({ length: jobs }, async () => {
      for (let s = await next(); s; s = await next()) await classify(s);
    }),
  );
  console.error(
    `${sent} slices: ${floors.stored} floors stored${images ? `, ${floors.unseen} stored without seeing the pictures` : ""}, ${floors.refused} refused, ${floors.failed} not classified or not sent, ${floors.withdrawn} withdrawn by an author${floors.unasked ? `, ${floors.unasked} not asked within --max-usd` : ""}`,
  );
  if (spend.paid) console.error(`$${spend.paid.toFixed(2)} paid to the Anthropic API`);
  if (floors.failed || floors.refused || floors.unseen) process.exitCode = 1;
}

interface LabeledItem {
  pid: number;
  contentHash: string;
  stances: Override["stances"];
  purpose: string | null;
  sarcasm: boolean | null;
  source: "random" | "case";
  item: Slice;
}

interface StoredClassification {
  pid: number;
  contentHash: string;
  termsHash: string;
  classifier: string;
  promptVer: string;
  answers: ReplyAnswers;
  imagesSeen: boolean;
}

type Read = { answers: ReplyAnswers; imagesSeen: boolean };

const targetOfItem = (it: LabeledItem) => it.item.floors.find((f) => f.target?.pid === it.pid);

/**
 * Where one classifier's reading of the labeled replies is grossly wrong: a strong stance a person reads the other way
 * or as no stance (and how many of those on a reply the person read as a joke: troll or sarcastic), sarcasm and attack
 * called where the person sees none, and every entity for which a single reply alone would make a 实锤 label (a
 * stance at SUSPECT_P the author feels strongly about, aggregate.ts), set against the person's stance.
 */
function score(name: string, items: LabeledItem[], readOf: (it: LabeledItem) => Read | null): void {
  const stance = [...new Set([YES, SUSPECT_P])].map((at) => ({ at, calls: 0, agreed: 0, reversed: 0, none: 0, joke: 0 }));
  const recall = { support: { hits: 0, total: 0 }, oppose: { hits: 0, total: 0 } };
  const sarcasm = { called: 0, agreed: 0 };
  const purpose = { n: 0, agreed: 0, attack: 0, attackAgreed: 0 };
  const single = { fired: 0, agreed: 0, other: 0, unlabeled: 0 };
  const pictures = { replies: 0, seen: 0 };
  let classified = 0;
  for (const it of items) {
    const r = readOf(it);
    for (const { key, stance } of it.stances) {
      if (stance !== "support" && stance !== "oppose") continue;
      recall[stance].total++;
      if ((r?.answers.stances[key]?.[stance] ?? 0) >= YES) recall[stance].hits++;
    }
    if (!r) continue;
    classified++;
    const { answers } = r;
    const floor = targetOfItem(it);
    if (floor && floorPictures(floor).length) {
      pictures.replies++;
      if (r.imagesSeen) pictures.seen++;
    }
    // As aggregate.ts: only a picture in the reply's own words can hide what it says.
    const ownImage = !!floor?.text.includes(IMAGE_TEXT);
    const attack = top(answers.purpose).option === "attack";
    const joke = it.purpose === "troll" || it.sarcasm === true;
    for (const [key, s] of Object.entries(answers.stances)) {
      const label = it.stances.find((x) => x.key === key)?.stance;
      const side = s.support >= SUSPECT_P ? "support" : s.oppose >= SUSPECT_P ? "oppose" : null;
      if (side && (answers.strong?.[key] ?? 0) >= SUSPECT_P && (!ownImage || r.imagesSeen)) {
        single.fired++;
        if (!label) single.unlabeled++;
        else if (label === side) single.agreed++;
        else single.other++;
      }
      if (!label) continue;
      for (const side of ["support", "oppose"] as const) {
        for (const row of stance) {
          if (s[side] < row.at) continue;
          row.calls++;
          if (label === side) row.agreed++;
          else if (label === "support" || label === "oppose") row.reversed++;
          else {
            row.none++;
            if (joke) row.joke++;
          }
        }
      }
    }
    if (it.sarcasm !== null && answers.sarcasm >= YES) {
      sarcasm.called++;
      if (it.sarcasm) sarcasm.agreed++;
    }
    if (it.purpose !== null) {
      purpose.n++;
      if (top(answers.purpose).option === it.purpose) purpose.agreed++;
      if (attack) {
        purpose.attack++;
        if (it.purpose === "attack") purpose.attackAgreed++;
      }
    }
  }
  console.log(`\n${name}: ${classified} of ${items.length} labeled replies classified`);
  for (const [side, { hits, total }] of Object.entries(recall)) console.log(`  ${side} recall including missing answers: ${hits}/${total}`);
  for (const s of stance)
    console.log(`  stance at ≥ ${s.at}: ${s.calls} calls, ${s.agreed} agreed, ${s.reversed} read the other way, ${s.none} read as no stance (${s.joke} on a joke)`);
  console.log(`  sarcasm at ≥ ${YES}: ${sarcasm.called} called, ${sarcasm.agreed} agreed`);
  console.log(`  purpose: top option matched ${purpose.agreed} of ${purpose.n}; attack called ${purpose.attack}, agreed ${purpose.attackAgreed}`);
  console.log(
    `  实锤 from a single reply: ${single.fired} entities; the person reads the same stance ${single.agreed}, another stance ${single.other}, no stance label ${single.unlabeled}`,
  );
  console.log(`  pictures: ${pictures.replies} replies have them, own or quoted; the classification saw them in ${pictures.seen}`);
}

async function evalClassifier(classifier: string | undefined): Promise<void> {
  const jobs = count("jobs");
  const limit = opt.limit === undefined ? undefined : count("limit");
  const set = await api<{ items: LabeledItem[]; classifications: StoredClassification[] }>("GET", "/gold");
  const items = [...set.items.filter(i => i.source === "random"), ...set.items.filter(i => i.source === "case")].slice(0, limit);
  const withdrawn = new Set<LabeledItem>();
  function report(name: string, read: (it: LabeledItem) => Read | null) {
    const eligible = items.filter(it => !withdrawn.has(it));
    score(name, eligible.filter(it => it.source === "random"), read);
    score(name + ", correction cases", eligible.filter(it => it.source === "case"), read);
  }
  const stored = new Map<string, StoredClassification[]>();
  for (const j of set.classifications) {
    const k = `${j.classifier}@${j.promptVer}`;
    stored.set(k, [...(stored.get(k) ?? []), j]);
  }
  // Only a classification of the labeled input compares: same reply version and the same candidates and glossary
  // entries.
  const storedOf = (js: StoredClassification[]) => (it: LabeledItem) =>
    js.find((j) => j.pid === it.pid && j.contentHash === it.contentHash && j.termsHash === targetOfItem(it)?.target?.termsHash) ?? null;
  // Each labeled reply version is scored on the answer from its own slice; edited versions of one reply are separate.
  const fresh = new Map<LabeledItem, Read>();
  let failed = 0;
  if (classifier) await pool(items, jobs, async (it) => {
    try {
      const a = await ask(classifier, it.item, !opt["no-images"]);
      const parsed = parseReplies(it.item, a.output, a.attached);
      const j = parsed.classified.find((x) => x.pid === it.pid && x.contentHash === it.contentHash);
      if (j) fresh.set(it, { answers: j.answers, imagesSeen: j.imagesSeen });
      else throw new Error(parsed.rejected.find((r) => r.pid === it.pid)?.reason ?? "not answered");
    } catch (e) {
      if (e instanceof AuthorOptedOut) withdrawn.add(it);
      else failed++;
      console.error(`${it.pid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  if (withdrawn.size) console.error(`${withdrawn.size} labeled replies were withdrawn by an author and are not scored`);
  for (const [k, js] of stored) report(`stored ${k}`, storedOf(js));
  if (!classifier) return;
  if (spend.paid) console.error(`$${spend.paid.toFixed(2)} paid to the Anthropic API`);
  const freshOf = (it: LabeledItem) => fresh.get(it) ?? null;
  const name = `${classifier}@${PROMPT_VER} (${opt["target-strength"] ? "target-strength" : "now"})`;
  report(name, freshOf);
  if (failed) {
    console.error(`${failed} labeled replies got no usable answer and count as misses for recall`);
    process.exitCode = 1;
  }
}

async function reply(pid: number) {
  const { slice } = await api<{ slice: Slice | null }>("GET", `/replies/${pid}`);
  if (!slice || !eligible(slice)) throw new Error("Ineligible reply");
  return slice;
}

async function prepare() {
  const ids = selection.parse(JSON.parse(readFileSync(0, "utf8")));
  const items = [];
  for (const pid of new Set(ids)) {
    const slice = await reply(pid);
    await checkAuthors(slice);
    items.push({ pid, digest: digest(slice) });
  }
  console.log(JSON.stringify(items));
}

async function compare(classifier: string) {
  const items = plan.parse(JSON.parse(readFileSync(0, "utf8")));
  const jobs = count("jobs");
  if (!classifier.startsWith("gpt-") || jobs < 2 || jobs > 4 || items.length > count("limit") || new Set(items.map(i => i.pid)).size !== items.length)
    throw new Error("Compare needs a GPT classifier, 2–4 jobs and distinct replies within --limit");
  const pairs = [];
  for (let i = 0; i < items.length; i += jobs) {
    const batch = await Promise.all(items.slice(i, i + jobs).map(async ({ pid, digest: expected }) => {
      const slice = await reply(pid);
      const floor = slice.floors.find(f => f.target?.pid === pid);
      const target = floor?.target;
      if (!target || digest(slice) !== expected) throw new Error("Changed reply");
      const read = async (candidate: boolean) => {
        const { output } = await ask(classifier, slice, false, false, candidate);
        const { classified } = parseReplies(slice, output, null);
        const result = classified.find(j => j.pid === pid && j.contentHash === target.contentHash);
        if (!result) throw new Error("Missing paired answer");
        return result.answers;
      };
      const a = await read(false);
      const b = await read(true);
      return { uid: floor.uid, readings: target.candidates.map(({ key }) => ({
        pid, contentHash: target.contentHash, key, a: readingOf(a, key), b: readingOf(b, key),
      })) };
    }));
    pairs.push(...batch);
  }
  console.log(JSON.stringify({ uids: [...new Set(pairs.map(p => p.uid))], pairs: pairs.flatMap(p => p.readings) }));
}

const show = (x: unknown) => console.log(JSON.stringify(x, null, 2));

if (cmd === "run" && opt.classifier) await runClassifier(opt.classifier);
else if (cmd === "prepare") await prepare();
else if (cmd === "compare" && opt.classifier) await compare(opt.classifier);
else if (cmd === "show" && arg) show(await api("GET", `/replies/${arg}`));
else if (cmd === "user" && arg) show(await api("GET", `/users/${arg}`));
else if (cmd === "review") show(await api("GET", "/review"));
else if (cmd === "override" && arg && opt.delete) await api("DELETE", `/overrides/${arg}?content_hash=${encodeURIComponent(opt.delete)}`);
else if (cmd === "override" && arg && opt["content-hash"] && (opt.stance || opt.purpose || opt.sarcasm)) {
  const stances = (opt.stance ? opt.stance.split(",") : []).map((kv) => {
    const [key, stance] = kv.split("=");
    if (!key || !STANCE_OPTIONS.includes(stance as never)) throw new Error(`--stance takes key=${STANCE_OPTIONS.join("|")}`);
    return { key, stance };
  });
  if (opt.sarcasm !== undefined && opt.sarcasm !== "true" && opt.sarcasm !== "false") throw new Error("--sarcasm takes true or false");
  const sarcasm = opt.sarcasm === undefined ? null : opt.sarcasm === "true";
  show(await api("PUT", `/overrides/${arg}`, { content_hash: opt["content-hash"], stances, purpose: opt.purpose ?? null, sarcasm, source: "case", by: opt.by, note: opt.note ?? null }));
} else if (cmd === "gold" && arg === "sample") {
  const n = count("n");
  const drawn = await api<{ slices: Slice[]; skipped: Record<string, number>; unknown_op_tids: number[] }>("POST", "/gold/sample", { n, classified_by: opt["classified-by"] ?? null });
  for (const s of drawn.slices) {
    const t = s.floors.find((f) => f.target)!.target!;
    const label = { stances: Object.fromEntries(t.candidates.map((c) => [c.key, null])), purpose: null, sarcasm: null };
    // By floor ref, so whoever labels can open what the model was shown.
    const pictures = Object.fromEntries(
      s.floors.flatMap((f) => {
        const urls = floorPictures(f).flatMap((p) => (p ? [PICTURE_HOST + p] : []));
        return urls.length ? [[f.ref, urls]] : [];
      }),
    );
    console.log(JSON.stringify({ pid: t.pid, slice: s, pictures, label }));
  }
  console.error(`${drawn.slices.length} of ${n} drawn; fill "label" with ${STANCE_OPTIONS.join(" / ")} per entity`);
  const { no_slice, unknown_op, unknown_quote } = drawn.skipped;
  if (no_slice || unknown_op || unknown_quote) console.error(`passed over: ${no_slice} with no slice, ${unknown_op} in threads whose opening post's author is unknown or withheld, ${unknown_quote} quoting an unknown author`);
  // Opening page 1 of these with the extension makes their replies drawable, unless the author opted out.
  for (const tid of drawn.unknown_op_tids) console.error(`  https://bbs.nga.cn/read.php?tid=${tid}`);
} else if (cmd === "gold" && arg === "submit" && arg2) {
  const lines = readFileSync(arg2, "utf8").split("\n").filter(Boolean);
  let labeled = 0;
  let frozen = 0;
  for (const line of lines) {
    const { pid, slice, label } = JSON.parse(line) as { pid: number; slice: Slice; label: { stances: Record<string, string | null>; purpose: string | null; sarcasm: boolean | null } };
    const stances = Object.entries(label.stances).filter(([, v]) => v).map(([key, stance]) => ({ key, stance }));
    if (stances.length === 0 && label.purpose === null && label.sarcasm === null) continue;
    labeled++;
    const contentHash = slice.floors.find((f) => f.target?.pid === pid)!.target!.contentHash;
    try {
      const r = await api<{ frozen: boolean }>("PUT", `/overrides/${pid}`, { content_hash: contentHash, item: slice, stances, purpose: label.purpose, sarcasm: label.sarcasm, source: "random", by: opt.by, note: null });
      if (r.frozen) frozen++;
      else console.error(`${pid}: saved as a correction, but not kept in the labeled set: it is full or someone in the slice opted out`);
    } catch (e) {
      console.error(`${pid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  console.error(`${frozen} of ${labeled} labeled lines joined the labeled set (${lines.length - labeled} left unlabeled)`);
  if (frozen < labeled) process.exitCode = 1;
} else if (cmd === "eval") await evalClassifier(opt.classifier);
else {
  console.error("usage: see the comment at the top of scripts/op.ts");
  process.exit(2);
}
