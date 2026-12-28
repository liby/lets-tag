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
//   node scripts/op.ts prepare < ids.json > plan.json
//   node scripts/op.ts compare plan.json --classifier gpt-6.2-sol@low --limit 10 --jobs 2 > readings.json
//   node scripts/op.ts eval [--classifier gpt-6.2-sol@low --limit 10] [--jobs 4] [--no-images] [--max-usd 5]
//                                  scores stored answers and optionally the current prompt on the same labeled replies,
//                                  random ones before correction cases
//
// Reads LETS_TAG_SERVER and OPERATOR_TOKEN; inject the token from a secret manager, not typed into the shell. `gpt-*` classifiers run `codex exec` on the
// ChatGPT account it is signed in with; `claude-*` ones call the Anthropic API with ANTHROPIC_API_KEY and stop asking
// once what they could still spend would pass --max-usd (default 1). A slice is checked for authors who opted out right
// before it is sent. Output and draw files hold forum text: keep them out of the repository. `run` and `eval` exit 1
// when a floor got no answer the server or the labeled set could take.
import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs, promisify } from "node:util";
import { IMAGE_TEXT } from "@lets-tag/shared";
import { MAX_AGE_SEC, SUSPECT_P } from "../src/aggregate.ts";
import { STANCE_OPTIONS, top, YES, type Override, type ReplyAnswers } from "../src/answers.ts";
import { askClaude, ClassifierHttpError, maxClaudeUsd } from "../src/claude.ts";
import { required } from "../src/config.ts";
import { floorPictures, PROMPT_VER, render, type REPLY_PROMPTS, S4_TEXT_SYSTEM, slicePictures } from "../src/prompt.ts";
import { MAX_EXCLUDE, MAX_OPTOUT_UIDS } from "../src/op.ts";
import { authorsKnown, sliceAuthors, sliceContext, type Slice, type Target } from "../src/slice.ts";
import { groupBy, pool } from "../src/worker.ts";
import { comparison, contextOf, digest, eligible, MAX_SAMPLE, plan, progress, readings, sampleAnswer, selection, type Progress } from "./compare.ts";

const run = promisify(execFile);

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    classifier: { type: "string" },
    scope: { type: "string", default: "pending" },
    slices: { type: "string", default: "40" },
    jobs: { type: "string", default: "4" },
    "no-images": { type: "boolean", default: false },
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

function sampleLimit(classifier: string, jobs: number) {
  const limit = count("limit");
  if (limit > MAX_SAMPLE) throw new Error(`--limit cannot exceed ${MAX_SAMPLE} replies per sample`);
  if (classifier.startsWith("gpt-") && (jobs < 2 || jobs > 4)) throw new Error("GPT samples require --jobs 2 to 4");
  return limit;
}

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
    if (withdrawn(s)) throw new AuthorOptedOut();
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
}
type Requests = Map<string, Promise<Asked>>;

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

/** Hold the maximum for requests still in flight or whose final cost is unknown. */
const spend = { paid: 0, held: 0 };

class AuthorOptedOut extends Error {
  constructor() {
    super("an author in the slice opted out");
  }
}

const optedOut = new Set<number>();
const hidden = new Set<Slice>();
const withdrawn = (s: Slice) => hidden.has(s) || sliceAuthors(s).some(uid => optedOut.has(uid));

function gptPrompt(system: string, user: string) {
  return `${system}\n\n输入：\n${user}\n\n按输出格式回答，不要做别的事。`;
}

async function refreshWithdrawals(slices: Slice[], batchController?: AbortController) {
  const uids = [...new Set(slices.flatMap(sliceAuthors))];
  for (let i = 0; i < Math.max(uids.length, slices.length); i += MAX_OPTOUT_UIDS) {
    const batch = slices.slice(i, i + MAX_OPTOUT_UIDS);
    const { opted_out, withdrawn } = await api<{ opted_out: number[]; withdrawn: number[] }>("POST", "/optouts", {
      uids: uids.slice(i, i + MAX_OPTOUT_UIDS), contexts: batch.map(sliceContext),
    });
    if (!Array.isArray(withdrawn)) throw new Error("Server does not check context withdrawals");
    for (const index of withdrawn) hidden.add(batch[index]!);
    for (const uid of opted_out) optedOut.add(uid);
    if (withdrawn.length || opted_out.length) batchController?.abort(new AuthorOptedOut());
  }
}

async function checkAuthors(s: Slice, batchController?: AbortController): Promise<void> {
  await refreshWithdrawals([s], batchController);
  if (withdrawn(s)) throw new AuthorOptedOut();
}

/**
 * One slice through `classifier`: `gpt-<model>@<effort>` via `codex exec`, or a `claude-*` model via the Anthropic API.
 * With `targetPictures`, a slice whose targets' pictures cannot all be fetched is not asked: the answer could not count
 * as seeing them. Pictures of context floors are attached when they can be.
 */
async function ask(classifier: string, s: Slice, images: boolean, options: {
  targetPictures?: boolean; version?: (typeof REPLY_PROMPTS)[number]; requests?: Requests; batchController?: AbortController;
} = {}) {
  const [model, effort, extra] = classifier.split("@");
  const claude = !!model?.startsWith("claude-") && !effort;
  if (!model || extra !== undefined || (!claude && !(model.startsWith("gpt-") && effort))) throw new Error(`no runner for ${classifier}`);
  const dir = mkdtempSync(join(tmpdir(), "lets-tag-classify-"));
  try {
    const pics = images && slicePictures(s).length ? await fetchPictures(s, dir) : { attached: [], files: [] };
    const attached = images ? pics.attached : null;
    if (options.targetPictures) {
      const missing = s.floors.flatMap((f) => (f.target && floorPictures(f).some((p) => !pics.attached.includes(p)) ? [f.target] : []));
      if (missing.length) throw new MissingPictures(missing);
    }
    // Two slices can share an author first identified after labeling. An older response cannot clear
    // this slice once a concurrent check has seen a withdrawal, even if neither copy names that author.
    let before;
    do {
      before = hidden.size + optedOut.size;
      await checkAuthors(s, options.batchController);
      options.batchController?.signal.throwIfAborted();
      if (withdrawn(s)) throw new AuthorOptedOut();
    } while (before !== hidden.size + optedOut.size);
    const r = render(s, attached);
    if (options.version === "s4") r.system = S4_TEXT_SYSTEM;
    const send = async (): Promise<Asked> => {
      if (claude) {
        const most = maxClaudeUsd(model, r, pics.files.length);
        if (spend.paid + spend.held + most > maxUsd) throw new OverBudget(`--max-usd ${maxUsd} reached: $${spend.paid.toFixed(2)} paid, $${spend.held.toFixed(2)} reserved`);
        const pictures = pics.files.map((f) => ({ mediaType: "image/jpeg" as const, base64: readFileSync(f).toString("base64") }));
        const key = required("ANTHROPIC_API_KEY");
        spend.held += most;
        try {
          const a = await askClaude(key, model, r, pictures);
          spend.held -= most;
          spend.paid += a.usage.usd;
          return { output: a.output, model: a.model };
        } catch (e) {
          if (e instanceof ClassifierHttpError) spend.held -= most;
          throw e;
        }
      }
      writeFileSync(join(dir, "schema.json"), JSON.stringify(r.schema));
      const prompt = gptPrompt(r.system, r.user);
      const args = ["exec", "-m", model, "-c", `model_reasoning_effort="${effort}"`, "--ephemeral", "--skip-git-repo-check", "--sandbox", "read-only"];
      args.push("-C", dir, "-c", `projects={${JSON.stringify(realpathSync(dir))}={trust_level="trusted"}}`, "--output-schema", join(dir, "schema.json"), "-o", join(dir, "out.json"));
      if (pics.files.length) args.push("-i", pics.files.join(","));
      await new Promise<void>((ok, fail) => {
        const child = execFile("codex", [...args, "-"], { env: modelEnv, maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60_000 }, (e) => (e ? fail(e) : ok()));
        child.stdin!.on("error", () => {}); // a child that never started fails through the callback
        child.stdin!.end(prompt);
      });
      return { output: JSON.parse(readFileSync(join(dir, "out.json"), "utf8")), model };
    };
    const { requests } = options;
    if (!requests) return { ...await send(), attached };

    // Each frozen slice maps the same raw answer to its own entity keys and attachment paths.
    const key = digest([r, pics.files.map(f => hash("sha256", readFileSync(f)))]);
    const answer = requests.get(key) ?? send();
    requests.set(key, answer);
    return { ...await answer, attached };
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
      const a = await ask(classifier, s, !opt["no-images"], { targetPictures: images });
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
    const floor = targetOfItem(it);
    // As in aggregate.ts, only a picture in the reply's own words can hide what it says.
    const ownImage = !!floor?.text.includes(IMAGE_TEXT);
    if (floor && (ownImage || floor.quote?.text.includes(IMAGE_TEXT) || floorPictures(floor).length)) {
      pictures.replies++;
      if (r?.imagesSeen) pictures.seen++;
    }
    if (!r) continue;
    classified++;
    const { answers } = r;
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
  const limit = classifier ? sampleLimit(classifier, jobs) : opt.limit === undefined ? undefined : count("limit");
  const set = await api<{ items: LabeledItem[]; classifications: StoredClassification[] }>("GET", "/gold");
  const items = [...set.items.filter(i => i.source === "random"), ...set.items.filter(i => i.source === "case")].slice(0, limit);
  if (items.some(({ item, pid, contentHash }) => item.frozen?.pid !== pid || item.frozen.hash !== contentHash || !item.frozen.revision)) {
    throw new Error("Server did not identify the frozen sample");
  }
  const stored = groupBy(set.classifications, j => `${j.classifier}@${j.promptVer}`);
  // Only a classification of the labeled input compares: same reply version and the same candidates and glossary
  // entries.
  const storedOf = (js: StoredClassification[]) => (it: LabeledItem) =>
    js.find((j) => j.pid === it.pid && j.contentHash === it.contentHash && j.termsHash === targetOfItem(it)?.target?.termsHash) ?? null;
  // Each labeled reply version is scored on the answer from its own slice; edited versions of one reply are separate.
  const fresh = new Map<LabeledItem, Read>();
  const requests: Requests = new Map();
  if (classifier) await pool(items, jobs, async (it) => {
    if (withdrawn(it.item)) return;
    try {
      const a = await ask(classifier, it.item, !opt["no-images"], { requests });
      if (withdrawn(it.item)) return;
      fresh.set(it, sampleAnswer(it.item, it, a.output, a.attached));
    } catch (e) {
      console.error(`${it.pid}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  if (spend.paid) console.error(`$${spend.paid.toFixed(2)} paid to the Anthropic API`);
  await refreshWithdrawals(items.map(it => it.item));
  const eligible = items.filter(it => !withdrawn(it.item));
  const removed = items.length - eligible.length;
  if (removed) console.error(`${removed} labeled replies were withdrawn by an author and are not scored`);
  const random = eligible.filter(it => it.source === "random");
  const cases = eligible.filter(it => it.source === "case");
  console.log(`Labeled replies: random=${random.length}, correction cases=${cases.length}`);
  if (!stored.size) console.log("No stored classifications to score");
  function report(name: string, read: (it: LabeledItem) => Read | null) {
    score(name, random, read);
    score(name + ", correction cases", cases, read);
  }
  for (const [k, js] of stored) report(`stored ${k}`, storedOf(js));
  if (!classifier) return;
  const freshOf = (it: LabeledItem) => fresh.get(it) ?? null;
  report(`${classifier}@${PROMPT_VER} (now)`, freshOf);
  const failed = eligible.filter(it => !fresh.has(it)).length;
  if (failed) {
    console.error(`${failed} labeled replies got no usable answer and count as misses for recall`);
    process.exitCode = 1;
  }
}

class IneligibleReply extends Error {}

const invalidatesSample = (e: unknown) => e instanceof AuthorOptedOut || e instanceof IneligibleReply;

async function reply(pid: number, expected?: string, batchController?: AbortController) {
  function invalid(reason: string): never {
    const error = new IneligibleReply(reason);
    batchController?.abort(error);
    throw error;
  }
  const { slice, versions } = await api<{
    slice: Slice | null;
    versions: { contentHash: string; postdate: string }[];
  }>("GET", `/replies/${pid}`);
  const floors = slice?.floors.filter(f => f.target);
  const floor = floors?.[0];
  if (!slice || floors?.length !== 1 || floor?.target?.pid !== pid || !eligible(slice)) invalid("Ineligible reply");
  if (expected && digest(slice) !== expected) invalid("Changed reply");
  // The operator route builds the target from the winner. Other versions can have a different date.
  const { target, uid } = floor;
  const keys = target.candidates.map(c => c.key);
  if (!keys.length || new Set(keys).size !== keys.length) invalid("Invalid comparison targets");
  const version = versions.find(v => v.contentHash === target.contentHash);
  const posted = Date.parse(version?.postdate ?? "") / 1000;
  if (!(posted >= Math.floor(Date.now() / 1000) - MAX_AGE_SEC)) invalid("Reply outside replay window");
  return { slice, uid, target };
}

async function prepare() {
  const ids = selection.parse(JSON.parse(readFileSync(0, "utf8")));
  const items = [];
  for (const pid of ids) {
    const { slice } = await reply(pid);
    await checkAuthors(slice);
    items.push({ pid, digest: digest(slice) });
  }
  console.log(JSON.stringify(items));
}

async function compare(classifier: string, path?: string) {
  const prompts = comparison.parse({ a: "s4", b: PROMPT_VER, classifier });
  const jobs = count("jobs");
  const limit = sampleLimit(classifier, jobs);
  if (!path) throw new Error("Compare needs a private plan file to resume interrupted samples");
  path = realpathSync(path);
  const stat = statSync(path);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error("Use a regular plan file without hard links");
  const items = plan.parse(JSON.parse(readFileSync(path, "utf8")));
  if (!classifier.startsWith("gpt-") || items.length > limit || new Set(items.map(i => i.pid)).size !== items.length)
    throw new Error("Compare needs a GPT classifier and distinct replies within --limit");
  const file = path + ".partial";
  const lock = path + ".lock";
  const temp = join(lock, "next");
  mkdirSync(lock, { mode: 0o700 });
  try {
    const planId = digest(items);
    const saved = existsSync(file) ? progress.parse(JSON.parse(readFileSync(file, "utf8"))) : null;
    if (saved && saved.plan !== planId) throw new Error("Progress belongs to a different plan");
    async function readSample() {
      const sample = [];
      for (const item of items) {
        const current = await reply(item.pid, item.digest);
        await checkAuthors(current.slice);
        sample.push(current);
      }
      return sample;
    }
    const sample = await readSample();
    const requests = sample.map(({ slice }) => {
      const { user, system, schema } = render(slice, null);
      return digest([gptPrompt(S4_TEXT_SYSTEM, user), gptPrompt(system, user), schema]);
    });
    if (new Set(requests).size !== sample.length) throw new IneligibleReply("Duplicate model input");
    const answers: Progress["answers"] = saved?.answers ?? items.map(() => ({}));
    const checksum = () => digest([planId, prompts, requests, answers]);
    if (saved && (saved.checksum !== checksum() || answers.length !== items.length ||
        answers.some((pair, i) => Object.values(pair).some(a => a.length !== sample[i]!.target.candidates.length))))
      throw new Error("Progress does not match the sample and classifier");

    for (let i = 0; i < items.length; i += jobs) {
      for (const side of ["a", "b"] as const) {
        // Finish in-flight requests and save their readings before deciding whether to start another round.
        // Publish a failed preflight before yielding. A sibling may have an older response in flight.
        const batchController = new AbortController();
        const batch = await Promise.allSettled(items.slice(i, i + jobs).map(async (item, j) => {
          const pair = answers[i + j]!;
          if (pair[side]) return;
          // A new observation can identify an author the original slice's withdrawal check cannot see.
          const { slice, target } = await reply(item.pid, item.digest, batchController);
          const { output } = await ask(classifier, slice, false, { version: prompts[side], batchController });
          pair[side] = readings(slice, target, output);
          writeFileSync(temp, JSON.stringify({ plan: planId, checksum: checksum(), answers }), { mode: 0o600 });
          renameSync(temp, file);
        }));
        const failed = batch.filter(r => r.status === "rejected");
        if (failed.length) {
          const invalid = failed.find(r => invalidatesSample(r.reason));
          if (invalid) throw invalid.reason;
          await readSample();
          throw failed[0]!.reason;
        }
      }
    }
    await readSample();
    const pairs = sample.flatMap(({ slice, target, uid }, i) => {
      const context = contextOf(slice, uid);
      return target.candidates.map(({ key }, j) => ({
        pid: target.pid, contentHash: target.contentHash, digest: items[i]!.digest, key, context, a: answers[i]!.a![j]!, b: answers[i]!.b![j]!,
      }));
    });
    writeFileSync(1, JSON.stringify({ comparison: prompts, uids: [...new Set(sample.map(s => s.uid))], pairs }) + "\n");
  } catch (e) {
    if (invalidatesSample(e)) rmSync(file, { force: true });
    throw e;
  } finally {
    rmSync(temp, { force: true });
    rmdirSync(lock);
  }
}

const [cmd, arg, arg2] = positionals;
const show = (x: unknown) => console.log(JSON.stringify(x, null, 2));

if (cmd === "run" && opt.classifier) await runClassifier(opt.classifier);
else if (cmd === "prepare") await prepare();
else if (cmd === "compare" && opt.classifier) await compare(opt.classifier, arg);
else if (cmd === "show" && arg) {
  const detail = await api<{ slice: Slice | null }>("GET", `/replies/${arg}`);
  show({ ...detail, digest: detail.slice && authorsKnown(detail.slice) ? digest(detail.slice) : null });
}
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
