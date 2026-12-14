import { serve } from "@hono/node-server";
import { DrizzleQueryError } from "drizzle-orm";
import { createApp } from "./app.ts";
import { HAIKU_MONTHLY_USD, loadConfig } from "./config.ts";
import { connect, loggable, migrate } from "./db/client.ts";
import { verifyNames } from "./db/queries/observations.ts";
import { purgeExpired } from "./db/queries/retention.ts";
import { extractWords } from "./db/queries/words.ts";
import { Glossary, loadGlossaryData } from "./glossary.ts";
import { haikuClassifier } from "./claude.ts";
import { TABLE_EVERY_MS, TableStore } from "./table.ts";
import { Worker } from "./worker.ts";
import { vocabulary } from "./words.ts";

const PURGE_EVERY_MS = 60 * 60_000;
const TABLE_RETRY_MS = 30_000;
const WORKER_IDLE_MS = 15_000;

const config = loadConfig();
const db = connect(config.databaseUrl);
await migrate(db);
// A new quorum or trusted install can qualify existing names before the first purge.
await verifyNames(db, config.quorum);

const nowSec = () => Math.floor(Date.now() / 1000);
const tables = new TableStore(db);
const data = loadGlossaryData();
const glossary = new Glossary(data);
const vocab = vocabulary(data);
const app = createApp({ db, config, tables, glossary, vocab });

/**
 * Runs `fn` now and again after `delay(result)` ms, never overlapping itself; an error is logged, the result is then
 * undefined, and the loop goes on.
 */
function loop<T>(name: string, fn: () => Promise<T>, delay: (result: T | undefined) => number) {
  const run = async () => {
    let result: T | undefined;
    try {
      result = await fn();
    } catch (err) {
      console.error(`${name} failed:`, err instanceof DrizzleQueryError ? loggable(err) : err);
    }
    setTimeout(run, delay(result));
  };
  void run();
}

loop(
  "table",
  async () => {
    const version = await tables.generate({ quorum: config.quorum, collect: config.collect, nowSec: nowSec(), glossaryVer: glossary.version, teamOf: (key) => glossary.teamOf(key) });
    console.log(`table version ${version}`);
    await extractWords(db, config.quorum, vocab, nowSec());
  },
  () => tables.ready ? TABLE_EVERY_MS : TABLE_RETRY_MS,
);
loop(
  "purge",
  () => purgeExpired(db, nowSec(), glossary.version),
  () => PURGE_EVERY_MS,
);

if (config.anthropicKey) {
  const worker = new Worker({ db, quorum: config.quorum, glossary, classifier: haikuClassifier(config.anthropicKey), budget: { dailyUsd: config.haikuDailyUsd, monthlyUsd: HAIKU_MONTHLY_USD } });
  loop("worker", () => worker.runOnce(), (done) => (done ? 0 : WORKER_IDLE_MS));
} else {
  console.warn("ANTHROPIC_API_KEY is not set: the server classifies nothing itself");
}

serve({ fetch: app.fetch, port: config.port }, (info) => console.log(`listening on :${info.port}`));
