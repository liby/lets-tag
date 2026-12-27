import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { compare, request } from "../scripts/audit.ts";
import { paired } from "../scripts/paired.ts";
import { digest } from "../scripts/compare.ts";
import { MAX_AGE_SEC } from "../src/aggregate.ts";
import { maxClaudeUsd } from "../src/claude.ts";
import { Glossary } from "../src/glossary.ts";
import { render } from "../src/prompt.ts";
import { replySlice } from "../src/slice.ts";
import { GLOSSARY, replyAnswers } from "./fixtures.ts";

const head = { tid: 1, fid: 479, subject: "测试", subjectHash: "s", opExcerpt: null, opUids: [1] };
const floor = {
  pid: 10, uid: 2, lou: 1, contentHash: "v1", postdate: 123, ownText: "BLG 加油",
  quotedText: null, quotedPid: null, quotedUids: [], images: [], quotedImages: [],
};
const slices = [10, 11, 12].map(pid => {
  const row = { ...floor, pid, lou: pid - 9 };
  return replySlice(new Glossary(GLOSSARY), head, [row], [row]);
});
const slice = slices[0]!;
const plan = [{ pid: floor.pid, digest: digest(slice) }];
const classifier = "gpt-test@low";
const args = ["compare", "--classifier", classifier, "--jobs", "2", "--limit", "1"];
const s4 = "3dc9196480efe9cf1072e90108a8d60d799c9ca699923ed121025a5fd095d86c";
const s5 = "04b88d9de69882c7ae279fad9e4f5a76322d15be367a1c9157a843dc127203ef";
const answers = replyAnswers({ stances: [[1, 0]] }, ["c0"]);
const target = { floor: "F1", purpose: answers.purpose, sarcasm: 0, insult: 0, self_declared: 0, images_seen: false, why: "测试" };
const gold = {
  items: [{ pid: floor.pid, contentHash: floor.contentHash, source: "random", item: slice,
    stances: [{ key: "t:blg", stance: "support" }], purpose: null, sarcasm: null }],
  classifications: [{ pid: floor.pid, contentHash: floor.contentHash, termsHash: slice.floors[0]!.target!.termsHash,
    classifier, promptVer: "s4", answers: replyAnswers({ stances: [[1, 0]] }, ["t:blg"]), imagesSeen: false }],
};

function operator(argv: string[], input: unknown, options: {
  dir?: string; withdrawAfter?: number; omit?: number | "all"; age?: number; alias?: boolean; duplicate?: "floor" | "stance";
  gold?: typeof gold; withdrawAtCheck?: number; failCheck?: number; replies?: typeof slices;
  withdrawnContext?: { uid: number; replies: typeof slices };
  staleCheck?: number; preflight?: number | "both";
  hiddenQuoteAfter?: number; oldServer?: boolean; unversioned?: boolean; claudeError?: "timeout" | "http";
} = {}) {
  const dir = options.dir ?? mkdtempSync(join(tmpdir(), "lets-tag-compare-"));
  if (!options.dir) onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "plan.json");
  if (argv[0] === "compare") {
    writeFileSync(file, JSON.stringify(input));
    if (options.alias) symlinkSync(file, file + ".alias");
    argv = [...argv, options.alias ? file + ".alias" : file];
  }
  const preload = join(dir, "api.mjs");
  const log = join(dir, "requests");
  writeFileSync(preload, `
    import { appendFileSync, existsSync, readFileSync } from "node:fs";
    const now = Date.now();
    Date.now = () => now;
    let checks = 0;
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    globalThis.fetch = async (url, init) => {
      const route = init.method + " " + new URL(url).pathname;
      const log = ${JSON.stringify(log)};
      const calls = existsSync(log) ? readFileSync(log, "utf8").trim().split("\\n").length : 0;
      const withdrawn = calls >= ${options.withdrawAfter ?? Infinity};
      if (route.startsWith("GET /op/v1/replies/")) {
        const pid = Number(route.split("/").pop());
        const versions = [
          { contentHash: "other", postdate: new Date(now) },
          { contentHash: "v1", postdate: new Date(Math.floor(now / 1000) * 1000 - ${options.age ?? 0} * 1000) },
        ];
        const replies = withdrawn ? ${JSON.stringify(options.withdrawnContext?.replies ?? options.replies ?? slices)} : ${JSON.stringify(options.replies ?? slices)};
        if (checks >= 2 && pid === ${options.preflight === "both" ? 0 : options.preflight ?? 0}) {
          await waiting;
          return Response.json({ slice: { ...replies[pid - 10], subject: "改过" }, versions });
        }
        return Response.json({ slice: replies[pid - 10], versions });
      }
      if (route === "GET /op/v1/gold") {
        const set = ${JSON.stringify(options.gold ?? gold)};
        if (!${!!options.unversioned}) {
          for (const row of set.items) row.item.frozen = { pid: row.pid, hash: row.contentHash, revision: "1.234567" };
        }
        return Response.json(set);
      }
      if (route === "POST /op/v1/optouts") {
        const uid = ${options.withdrawnContext?.uid ?? 1};
        const hidden = ++checks === ${options.withdrawAtCheck ?? 0} || withdrawn;
        if (checks === ${options.failCheck ?? 0}) throw new Error("Check failed");
        const { uids, contexts = [] } = JSON.parse(init.body);
        if (${!!options.preflight} && checks === 3) {
          if (${options.preflight === "both"}) await waiting;
          else {
            release();
            await new Promise(resolve => setImmediate(resolve));
          }
        }
        if (checks === 4) release();
        if (${!!options.staleCheck} && checks > ${argv[0] === "compare" ? 2 : 0}) {
          const old = checks === ${options.staleCheck ?? 0};
          if (old) await new Promise(resolve => setImmediate(resolve));
          return Response.json({ opted_out: [], withdrawn: old ? [] : contexts.flatMap((c, i) => c.tid === 1 ? [i] : []) });
        }
        const stale = contexts.flatMap((c, i) => calls >= ${options.hiddenQuoteAfter ?? Infinity} && c.frozen?.revision === "1.234567" && c.quotes.some(q => q.pid === 10) ? [i] : []);
        return Response.json({ opted_out: hidden && uids.includes(uid) ? [uid] : [], withdrawn: ${!!options.oldServer} ? undefined : stale });
      }
      if (route === "POST /v1/messages") {
        appendFileSync(log, JSON.stringify(JSON.parse(init.body).messages) + "\\n");
        if (${options.claudeError === "timeout"}) throw new Error("Timed out");
        return new Response("Rejected", { status: 400 });
      }
      throw new Error("Unexpected request " + route);
    };
  `);
  // The child can only find this executable, even on a machine with a signed-in CLI.
  writeFileSync(join(dir, "codex"), `#!${process.execPath}
    const fs = require("node:fs");
    const path = ${JSON.stringify(log)};
    const strong = fs.existsSync(path) ? 0.3 : 0.9;
    const schema = JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf("--output-schema") + 1]));
    const model = process.argv[process.argv.indexOf("-m") + 1];
    const effort = process.argv[process.argv.indexOf("-c") + 1];
    fs.appendFileSync(path, JSON.stringify({ prompt: fs.readFileSync(0, "utf8"), schema, model, effort }) + "\\n");
    const stances = [{ c: "c0", ...${JSON.stringify(answers.stances.c0)}, strong }];
    const omit = ${JSON.stringify(options.omit ?? 0)};
    const missing = omit === "all" || fs.readFileSync(path, "utf8").trim().split("\\n").length === omit;
    const refs = schema.properties.targets.items.properties.floor.enum;
    const targets = missing ? [] : [{ ...${JSON.stringify(target)}, floor: refs[0], stances }];
    const opposite = { ...stances[0], support: 0, oppose: 1 };
    const duplicate = strong === 0.3 || ${argv[0] === "eval"};
    if (duplicate && ${options.duplicate === "floor"}) targets.push({ ...targets[0], stances: [opposite] });
    if (duplicate && ${options.duplicate === "stance"}) stances.push(opposite);
    fs.writeFileSync(process.argv[process.argv.indexOf("-o") + 1], JSON.stringify({ targets }));
  `, { mode: 0o700 });
  const result = spawnSync(process.execPath, ["--import", preload, "scripts/op.ts", ...argv], {
    cwd: join(import.meta.dirname, ".."), input: JSON.stringify(input), encoding: "utf8", timeout: 5000,
    env: { PATH: dir, HOME: dir, TMPDIR: dir, LETS_TAG_SERVER: "https://test.invalid", OPERATOR_TOKEN: "test", ANTHROPIC_API_KEY: "test" },
  });
  return { ...result, dir, log, partial: file + ".partial" };
}

it("provides a manual audit digest only for a reply with known authors", () => {
  for (const reply of [slice, { ...slice, opUids: [] }]) {
    const run = operator(["show", "10"], null, { replies: [reply] });
    expect(run.status, run.stderr).toBe(0);
    expect(JSON.parse(run.stdout)).toMatchObject({ slice: reply, digest: reply.opUids.length ? digest(reply) : null });
    expect(existsSync(run.log)).toBe(false);
  }
});

it("asks for s4 and s5 once each on the prepared text, with the same schema and separate strengths", () => {
  const run = operator(args, plan);
  expect(run.status, run.stderr).toBe(0);
  const requests = readFileSync(run.log, "utf8").trim().split("\n").map(line => {
    const { prompt, ...options } = JSON.parse(line);
    return { ...options, digest: digest(prompt) };
  });
  const options = { schema: render(slice, null).schema, model: "gpt-test", effort: 'model_reasoning_effort="low"' };
  expect(requests).toEqual([{ ...options, digest: s4 }, { ...options, digest: s5 }]);
  expect(request.parse(JSON.parse(run.stdout))).toEqual({
    changes: [],
    comparison: { a: "s4", b: "s5", classifier }, uids: [2],
    pairs: [{ pid: 10, contentHash: "v1", digest: digest(slice), key: "t:blg", context: [digest(1)], a: { direction: 1, strength: 0.9 }, b: { direction: 1, strength: 0.3 } }],
  });
});

it("checks the whole plan before asking about even the first batch", () => {
  const prepared = operator(["prepare"], [10, 11, 12]);
  expect(prepared.status, prepared.stderr).toBe(0);
  const items = JSON.parse(prepared.stdout);
  items[2].digest = digest({ ...slices[2], subject: "改过" });
  const run = operator([...args.slice(0, -1), "3"], items);
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("Changed reply");
  expect(existsSync(run.log)).toBe(false);
});

it("refuses unbounded or over-budget samples", () => {
  for (const run of [
    operator([...args.slice(0, -1), "49"], plan),
    operator(["eval", "--classifier", classifier], null),
    operator(["eval", "--classifier", classifier, "--limit", "1", "--jobs", "8"], null),
  ]) {
    expect(run.status).toBe(1);
    expect(run.stderr).toMatch(/--jobs|--limit/);
    expect(existsSync(run.log)).toBe(false);
  }
});

it("keeps stored scores on their original version and labels fresh evaluation with the current prompt", () => {
  const cached = operator(["eval"], null);
  expect(cached.status, cached.stderr).toBe(0);
  expect(cached.stdout).toContain("stored gpt-test@low@s4: 1 of 1");
  expect(existsSync(cached.log)).toBe(false);
  const fresh = operator(["eval", "--classifier", classifier, "--limit", "1", "--no-images"], null);
  expect(fresh.status, fresh.stderr).toBe(0);
  expect(fresh.stdout).toContain("gpt-test@low@s5 (now): 1 of 1");
  expect(digest(JSON.parse(readFileSync(fresh.log, "utf8")).prompt)).toBe(s5);
});

const evaluate = ["eval", "--classifier", classifier, "--jobs", "2", "--limit", "3", "--no-images"];
const items = slices.map((item, i) => ({ ...gold.items[0]!, pid: 10 + i, item, source: i === 2 ? "case" : "random" }));
const classifications = items.map(({ pid }) => ({ ...gold.classifications[0]!, pid }));

it.each([0, 1])("drops a newly withdrawn quote from frozen reports after %i calls", hiddenQuoteAfter => {
  const row = { ...floor, quotedText: "引用", quotedPid: 9, quotedUids: [3] };
  const item = replySlice(new Glossary(GLOSSARY), head, [row], [row]);
  const run = operator(evaluate, null, { hiddenQuoteAfter, gold: { items: [{ ...items[0]!, item }], classifications } });
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(run.log)).toBe(hiddenQuoteAfter === 1);
  expect(run.stdout).toContain("stored gpt-test@low@s4: 0 of 0");
  expect(run.stdout).toContain("gpt-test@low@s5 (now): 0 of 0");
});

it.each(["oldServer", "unversioned"])("withholds requests and reports if the server cannot check a sample: %s", flag => {
  const run = operator(evaluate, null, { [flag]: true });
  expect(run.status).toBe(1);
  expect(run.stdout).toBe("");
  expect(existsSync(run.log)).toBe(false);
});

it.each(["timeout", "http"] as const)("reserves the cost of unanswered Claude requests: %s", claudeError => {
  const model = "claude-haiku-5-5";
  const second = { ...items[1]!, item: { ...slices[1]!, subject: "不同" } };
  const sample = [items[0]!, second];
  const budget = Math.max(...sample.map(it => maxClaudeUsd(model, render(it.item, null))));
  const run = operator(["eval", "--classifier", model, "--jobs", "1", "--limit", "2", "--no-images", "--max-usd", String(budget)], null,
    { claudeError, gold: { items: sample, classifications } });
  expect(run.status).toBe(1);
  expect(readFileSync(run.log, "utf8").trim().split("\n")).toHaveLength(claudeError === "timeout" ? 1 : 2);
  expect(run.stderr).toContain(claudeError === "timeout" ? "reserved" : "Rejected");
});

it("reports unclassified labels after withdrawals have been checked", () => {
  const run = operator(["eval"], null, { gold: { items, classifications: [] } });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout).toContain("Labeled replies: random=2, correction cases=1");
  expect(run.stdout).toContain("No stored classifications");
});

it("counts picture placeholders even on a missing answer", () => {
  const item = { ...slice, floors: slice.floors.map(f => ({ ...f, text: f.text + "[图片]" })) };
  const run = operator(evaluate, null, { omit: "all", gold: { ...gold, items: [{ ...items[0]!, item }] } });
  expect(run.status).toBe(1);
  expect(run.stdout.match(/pictures: 1 replies have them, own or quoted; the classification saw them in 0/g)).toHaveLength(2);
});

it("links sampled authors through the frozen context without requesting the context authors' cards", () => {
  const replies = items.map(({ pid }, i) => {
    const row = { ...floor, pid, uid: 10 + i, lou: 2 };
    const previous = { ...floor, pid: pid + 10, uid: i === 2 ? 31 : 30, ownText: "前楼" };
    return replySlice(new Glossary(GLOSSARY), { ...head, tid: i + 1, subject: "测试" + i, opUids: [40 + i] }, [previous, row], [row]);
  });
  const prepared = operator(["prepare"], items.map(i => i.pid), { replies });
  expect(prepared.status, prepared.stderr).toBe(0);
  const run = operator([...args.slice(0, -1), "3"], JSON.parse(prepared.stdout), { replies });
  expect(run.status, run.stderr).toBe(0);
  const { uids, pairs, comparison } = request.parse(JSON.parse(run.stdout));
  expect(uids).toEqual([10, 11, 12]);
  const now = Math.floor(Date.now() / 1000);
  const rows = replies.map(({ tid, floors }) => {
    const { pid, uid, target } = floors[1]!;
    const answers = replyAnswers({ stances: [[1, 0]], strong: [1] }, ["t:blg"]);
    return {
      pid, uid, tid, postdate: now, contentHash: target!.contentHash, textHash: "text", hasImage: false,
      classification: { ...answers, candidates: target!.candidates, strong: answers.strong!, imagesSeen: false, conflicts: [], unconfirmed: [] },
    };
  });
  const current = new Map(replies.map(s => [s.floors[1]!.pid, s]));
  const { result } = compare({ slices: current, rows, now, teamOf: key => key, hidden: new Set(), disputed: new Set() }, pairs!);
  const input = result.map(r => JSON.stringify({ ...r, comparison, gold: [] })).join("\n");
  const score = spawnSync(process.execPath, ["scripts/paired.ts"], {
    cwd: join(import.meta.dirname, ".."), input, encoding: "utf8", timeout: 5000, env: { HOME: run.dir, TMPDIR: run.dir },
  });
  expect(score.status).toBe(1);
  expect(score.stderr).toContain("original audit request");
  expect(score.stdout).toBe("");
  expect(paired(result.map(r => ({ ...r, comparison, gold: [] })))).toMatchObject({ groups: 2, rows: 3, controls: 0 });
});

it.each([false, true])("rechecks both reports after the last response, missing answer: %s", missing => {
  const run = operator(evaluate, null, { withdrawAfter: 1, omit: missing ? "all" : undefined });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stdout.match(/support recall including missing answers: 0\/0/g)).toHaveLength(4);
  expect(run.stderr).not.toContain("count as misses");
});

it("checks withdrawals for stored-only reports", () => {
  const cached = operator(["eval"], null, { withdrawAtCheck: 1 });
  expect(cached.status, cached.stderr).toBe(0);
  expect(cached.stdout).toContain("stored gpt-test@low@s4: 0 of 0");
});

it("withholds both reports when the final check fails", () => {
  const failed = operator(evaluate, null, { failCheck: 2 });
  expect(failed.status).toBe(1);
  expect(failed.stderr).toContain("Check failed");
  expect(failed.stdout).toBe("");
});

it.each(["floor", "stance"] as const)("counts a contradictory %s as a missing fresh answer", duplicate => {
  const run = operator(evaluate, null, { duplicate });
  expect(run.status).toBe(1);
  expect(run.stdout).toContain("stored gpt-test@low@s4: 1 of 1");
  expect(run.stdout).toContain("gpt-test@low@s5 (now): 0 of 1");
  expect(run.stdout).toContain("support recall including missing answers: 0/1");
});

const copy = { ...floor, pid: 11, uid: 5 };
const sameInput = replySlice(new Glossary(GLOSSARY), { ...head, tid: 2, opUids: [3] }, [copy], [copy]);

it("shares an identical diagnostic request within the reply limit and keeps each version's judgment", () => {
  const other = { ...items[1]!, item: sameInput, stances: [{ key: "t:blg", stance: "oppose" }] };
  const run = operator(["eval", "--classifier", classifier, "--limit", "2", "--no-images"], null, {
    gold: { items: [items[2]!, items[0]!, other], classifications },
  });
  expect(run.status, run.stderr).toBe(0);
  expect(readFileSync(run.log, "utf8").trim().split("\n")).toHaveLength(1);
  expect(run.stdout).toContain("gpt-test@low@s5 (now): 2 of 2 labeled replies classified\n  support recall including missing answers: 1/1\n  oppose recall including missing answers: 0/1");
  expect(run.stdout).toContain("gpt-test@low@s5 (now), correction cases: 0 of 0");
});

it("refuses identical model inputs in a study before either prompt runs", () => {
  const run = operator([...args.slice(0, -1), "2"], [...plan, { pid: 11, digest: digest(sameInput) }], { replies: [slice, sameInput] });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("Duplicate model input");
  expect(existsSync(run.log)).toBe(false);
});

it("drops earlier answers from both reports when a correction reveals a shared author's withdrawal", () => {
  const unrelated = { ...items[1]!, item: { ...slices[1]!, tid: 2, opUids: [3] } };
  const run = operator(evaluate, null, { gold: { items: [items[0]!, unrelated, items[2]!], classifications }, withdrawAfter: 1 });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).toContain("2 labeled replies were withdrawn");
  expect(run.stdout).toContain("stored gpt-test@low@s4: 1 of 1");
  expect(run.stdout).toContain("gpt-test@low@s5 (now): 1 of 1");
  expect(run.stdout.match(/correction cases: 0 of 0/g)).toHaveLength(2);
});

it("does not count a missing answer as a miss after a shared author withdraws", () => {
  const run = operator(evaluate, null, { gold: { items, classifications }, withdrawAfter: 1, omit: "all" });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).toContain("3 labeled replies were withdrawn");
  expect(run.stdout.match(/support recall including missing answers: 0\/0/g)).toHaveLength(4);
});

it.each([1, 2])("ignores a stale concurrent check when check %i reports a withdrawal before sending", withdrawAtCheck => {
  const run = operator(evaluate, null, { gold: { items, classifications }, withdrawAtCheck });
  expect(run.status, run.stderr).toBe(0);
  expect(existsSync(run.log)).toBe(false);
  expect(run.stderr).toContain("3 labeled replies were withdrawn");
});

it.each([1, 2])("rechecks a stale response for a shared later author before sending sample %i", staleCheck => {
  const control = { ...items[2]!, item: { ...slices[2]!, tid: 2, subject: "另一个帖子" } };
  const run = operator(evaluate, null, { gold: { items: [items[0]!, items[1]!, control], classifications }, staleCheck });
  expect(run.status, run.stderr).toBe(0);
  expect(run.stderr).toContain("2 labeled replies were withdrawn");
  expect(JSON.parse(readFileSync(run.log, "utf8")).prompt).toContain(control.item.subject);
  expect(run.stdout).toContain("gpt-test@low@s5 (now), correction cases: 1 of 1");
});

it.each([10, 11, "both"] as const)("honors concurrent preflight results before dispatch: %s", preflight => {
  const plans = slices.slice(0, 2).map((s, i) => ({ pid: i + 10, digest: digest(s) }));
  const run = operator([...args.slice(0, -1), "2"], plans, { preflight });
  if (preflight === "both") {
    expect(run.status, run.stderr).toBe(0);
    expect(readFileSync(run.log, "utf8").trim().split("\n")).toHaveLength(4);
  } else {
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Changed reply");
    expect(run.stdout).toBe("");
    expect(existsSync(run.log)).toBe(false);
    expect(existsSync(run.partial)).toBe(false);
  }
});

it.each([3, 4])("cancels a stale comparison check %i after a concurrent withdrawal", staleCheck => {
  const plans = slices.slice(0, 2).map((s, i) => ({ pid: i + 10, digest: digest(s) }));
  const run = operator([...args.slice(0, -1), "2"], plans, { staleCheck });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("opted out");
  expect(run.stdout).toBe("");
  expect(existsSync(run.log)).toBe(false);
  expect(existsSync(run.partial)).toBe(false);
});

it("checks withdrawals again before B and never emits a partial pair", () => {
  const run = operator(args, plan, { withdrawAfter: 1 });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("opted out");
  expect(run.stdout).toBe("");
  expect(readFileSync(run.log, "utf8").trim().split("\n")).toHaveLength(1);
  expect(existsSync(run.partial)).toBe(false);
});

it.each(["quote", "opening post", "later batch", "failed call"])("rejects a stale sample after a new author attribution (%s)", scenario => {
  const i = scenario === "later batch" ? 2 : 0;
  const row = { ...floor, pid: 10 + i, lou: 1 + i, quotedPid: 9, quotedUids: [3], quotedText: "原话" };
  const replies = slices.slice(0, i + 1);
  replies[i] = replySlice(new Glossary(GLOSSARY), { ...head, opExcerpt: "开头" }, [row], [row]);
  // A new observation names a withdrawn author outside the original slice. The target version stays the same.
  const hidden = [...replies];
  hidden[i] = scenario === "opening post"
    ? { ...replies[i]!, opExcerpt: null, opUids: [] }
    : { ...replies[i]!, floors: replies[i]!.floors.map(f => ({ ...f, quote: null })) };
  const items = replies.map((s, j) => ({ pid: 10 + j, digest: digest(s) }));
  const withdrawAfter = i ? 4 : scenario === "failed call" ? 2 : 1;
  const run = operator([...args.slice(0, -1), String(items.length)], items, {
    replies, withdrawAfter, withdrawnContext: { uid: 4, replies: hidden }, omit: scenario === "failed call" ? 2 : undefined,
  });
  expect(run.status).toBe(1);
  expect(run.stdout).toBe("");
  expect(readFileSync(run.log, "utf8").trim().split("\n")).toHaveLength(withdrawAfter);
  expect(existsSync(run.partial)).toBe(false);
  expect(run.stderr).toMatch(/Ineligible reply|Changed reply/);
});

it("checks the winning post date in prepare and compare, including the replay cutoff itself", () => {
  const age = MAX_AGE_SEC + 1;
  for (const run of [operator(["prepare"], [10], { age }), operator(args, plan, { age })]) {
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("replay window");
    expect(existsSync(run.log)).toBe(false);
  }
  expect(operator(args, plan, { age: MAX_AGE_SEC }).status).toBe(0);
});

it("resumes just the missing reading with the same classifier and no stored forum text or IDs", () => {
  const argv = [...args.slice(0, -1), "3"];
  const items = JSON.parse(operator(["prepare"], [10, 11, 12]).stdout);
  const { dir, partial, log, status, stdout, stderr } = operator(argv, items, { omit: 6 });
  expect(status).toBe(1);
  expect(stderr).toContain("Missing paired answer");
  expect(stdout).toBe("");
  expect(statSync(partial).mode & 0o777).toBe(0o600);
  const saved = readFileSync(partial, "utf8");
  expect(saved).not.toMatch(/pid|uid|contentHash|t:blg|BLG|测试/);
  const wrong = operator(argv.map(a => a === classifier ? "gpt-test@medium" : a), items, { dir });
  expect(wrong.status).toBe(1);
  expect(wrong.stderr).toContain("Progress");
  const retry = operator(argv, items, { dir });
  expect(retry.status, retry.stderr).toBe(0);
  const calls = readFileSync(log, "utf8").trim().split("\n");
  expect(calls).toHaveLength(7);
  expect(new Set(calls).size).toBe(6);
  expect(calls[6]).toEqual(calls[5]);
  expect(request.parse(JSON.parse(retry.stdout)).pairs!.map(p => p.pid)).toEqual([10, 11, 12]);
  const again = operator(argv, items, { dir, alias: true });
  expect(again.stdout).toEqual(retry.stdout);
  expect(readFileSync(log, "utf8").trim().split("\n")).toEqual(calls);
});

it.each(["floor", "stance"] as const)("rejects a duplicate %s and retries only B through a symlink", duplicate => {
  const bad = operator(args, plan, { duplicate });
  expect(bad.status).toBe(1);
  expect(bad.stderr).toContain("Ambiguous paired answer");
  expect(bad.stdout).toBe("");
  const retry = operator(args, plan, { dir: bad.dir, alias: true });
  expect(retry.status, retry.stderr).toBe(0);
  expect(readFileSync(bad.log, "utf8").trim().split("\n")).toHaveLength(3);
});

it("drops progress if an author withdrew during a failed call", () => {
  const run = operator(args, plan, { omit: 2, withdrawAfter: 2 });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("opted out");
  expect(existsSync(run.partial)).toBe(false);
});

it("drops progress on a withdrawal before retrying", () => {
  const { dir, partial, log } = operator(args, plan, { omit: 2 });
  expect(existsSync(partial)).toBe(true);
  const run = operator(args, plan, { dir, withdrawAfter: 2 });
  expect(run.status).toBe(1);
  expect(run.stderr).toContain("opted out");
  expect(run.stdout).toBe("");
  expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
  expect(existsSync(partial)).toBe(false);
});
