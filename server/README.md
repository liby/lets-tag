# Let's Tag server

One Node.js process serves the API (`src/app.ts`), has Claude Haiku classify quorum-reached replies (`src/worker.ts`), regenerates the label table (`TABLE_EVERY_MS` in `src/table.ts`) and purges raw text (`src/db/queries/retention.ts`). It never requests NGA. The product rules it implements are in [docs/design.md](../docs/design.md).

## Environment

Defaults are in `loadConfig` (`src/config.ts`).

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Required. PostgreSQL connection string |
| `SECRET` | Required. HMAC key for challenges, install tokens and read tokens. Rotation invalidates all three |
| `PORT` | Listening port |
| `QUORUM` | Distinct installs required to confirm the same reply version or the same nickname for a uid, from 1 to `MAX_OBSERVERS` |
| `TRUSTED_INSTALLS` | Comma-separated install ids of the operator's seed runs. One alone reaches quorum but never outweighs readers. Removing an id withdraws reports that relied on it at the next table generation |
| `POW_DIFFICULTY` | Leading zero bits of `sha256(challenge + nonce)` an install must find, 0–256; each bit doubles the client's work |
| `TURNSTILE_SECRET` | Server-side key for verifying Turnstile responses |
| `WEB_ORIGINS` | Comma-separated origins for read tokens and user lookups. Defaults to `https://liby.github.io`. HTTP on `localhost` and `127.0.0.1` is also allowed on any port |
| `COLLECT` | Set to `off` to tell clients to stop uploading in lookup responses and discard incoming observations |
| `IP_HEADER` | Header carrying the client IP behind a proxy; unset uses the socket address |
| `ANTHROPIC_API_KEY` | Key of the online classifier; without it the server classifies nothing itself and only the operator's local classifiers do |
| `HAIKU_DAILY_USD` | US dollars the online classifier may spend per rolling 24 hours, unusable answers included. Larger = more spent, up to `HAIKU_MONTHLY_USD` (`src/config.ts`) per UTC calendar month whatever this is set to |
| `OPERATOR_TOKEN` | Bearer token of the operator routes (`/op/v1`, `src/op.ts`); unset, those routes do not exist |

Raising `QUORUM` or removing a trusted install can hide a nickname. The server keeps every nickname that ever qualified, even if it no longer meets the current threshold.

## Run

```sh
DATABASE_URL=postgres://… SECRET=dev pnpm -C server dev
```

The server applies the migrations in `drizzle/` at startup. The glossary file it reads is described in [glossary/README.md](../glossary/README.md).

The image builds from the repository root:

```sh
docker build -f server/Dockerfile .
```

## Deploy on Railway

In one Railway project:

1. Add a PostgreSQL database.
2. Add a service from this repository, leaving its root directory at the repository root, since the image copies `shared/` and `glossary/`. Set its healthcheck path to `/healthz`, and keep it at one replica: rate limits, the worker's backoff and table generation live in the process, so a second replica would double the limits and spend twice on the same replies.
3. Set its variables: `RAILWAY_DOCKERFILE_PATH=server/Dockerfile`, `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `SECRET` (a long random string), `IP_HEADER=x-real-ip` (Railway's edge puts the client address there), `QUORUM`, and when needed `TRUSTED_INSTALLS`, `OPERATOR_TOKEN` and `ANTHROPIC_API_KEY`.
4. Once the first deploy is healthy, generate a public domain for the service without giving a port: Railway sets `PORT` and targets the port the server listens on. Build the extension with `WXT_API_BASE=https://<that domain>`.

## User lookups

Deploy the new clients with the server. The migration drops `card_changes`, and older clients can no longer download the table or fetch hot replies by URL. Keep the Turnstile secret on the server. When moving the web page, update both `WEB_ORIGINS` and the hostnames configured in Turnstile.

Turnstile must report success on an allowed hostname. For local development, a successful response marked `metadata.result_with_testing_key: true` by Cloudflare skips the hostname check. A missing, invalid, expired or reused token or a hostname mismatch returns `turnstile_failed`. Other failures, including a missing secret, network error, timeout or non-2xx response, return `turnstile_unavailable` so the client can switch to proof of work. If the server logs `invalid-input-secret`, check `TURNSTILE_SECRET`.

Lookups return 503 `not_ready` until the first index build succeeds. After a failed first build, the server retries every 30 seconds (`TABLE_RETRY_MS` in `src/main.ts`). Once the index is ready, builds run every `TABLE_EVERY_MS`. If a build fails, lookups keep using the previous index. Opt-outs take effect immediately.

Keep request bodies and authorization headers out of logs. The server sends the visitor’s IP and Turnstile response to Cloudflare for verification. Read tokens expire after `READ_TOKEN_DAYS` (`src/pow.ts`). A 429 response gives the remaining wait in seconds in `Retry-After`.

## Test

```sh
pnpm -C server test                                   # unit tests; the database tests are skipped
TEST_DATABASE_URL=postgres://… pnpm -C server test    # plus the PostgreSQL tests
```

The PostgreSQL tests create a database of their own and drop it afterwards, so the role in `TEST_DATABASE_URL` needs `CREATEDB`.

## Schema

`src/db/schema.ts` is the only source of the schema, and only `src/db/` talks to the database. To change it, edit `schema.ts` and run `pnpm -C server db:generate --name <change>`, which writes the next migration to `drizzle/`. Read its SQL before committing: a column drizzle-kit takes for removed is dropped with its data when a database applies it.

The server applies pending migrations at startup. Never edit or delete a migration a deployed database has applied: the server refuses to start when the database's applied migrations differ from `drizzle/`, rather than run on tables the code no longer matches.

## Operating rules

- When a reply has several stored versions, the one reported by the most installs wins. A parser fix in the extension therefore does not replace what was already collected with the old parser: re-collect the affected pages (re-seed) after shipping it.
- `src/classifiers.ts` lists classifiers best first. A reply uses the best listed classifier under the first available version in `REPLY_PROMPTS`, then falls back to classifier rank. Probabilities count as returned. The operator routes accept only listed ids. Removing an id excludes its classifications from the table but keeps them in storage.
- Batch wording edits before prepending a new version to `REPLY_PROMPTS`. Each bump queues replies that reached `RECLASSIFY_MIN_STANCE`, and results count as they arrive. The online worker leaves picture-only replies to local classifiers. A glossary change re-asks only replies whose candidates or glossary entries changed. Bump `HOT_PROMPT_VER` for hot reply or title changes and `RULE_VER` when card computation changes.
- Local classification and corrections go through `scripts/op.ts` against the operator routes; its header lists the commands. It reads `LETS_TAG_SERVER` and `OPERATOR_TOKEN`; inject the token from a secret manager so it stays out of the shell. `gpt-*` classifiers run `codex exec` with the signed-in ChatGPT account and `claude-*` ones call the Anthropic API with `ANTHROPIC_API_KEY` (injected the same way), capped per run by `--max-usd`; both attach the replies' pictures from NGA's image host; `run --scope images` hands out replies whose pictures no classifier at or above that rank has seen. Pictures are converted with macOS `sips`, so elsewhere no picture gets attached.
- Checking a classifier for gross misreads: draw replies (`gold sample`, which prints why it passed others over and the threads to open on page 1 so their replies can be drawn), label them in the draw file, whose lines carry the slice's picture addresses, submit them (`gold submit`), then `eval --classifier <id>` classifies the labeled set and prints, beside every stored classification of it, the strong stances a person reads the other way or as no stance, how often sarcasm and attack were called where the person agrees, how often a single reply would make a 实锤 label, and how many picture replies the classification saw. Labeled replies keep their slice past the text purge, up to `MAX_ITEMS` (`src/db/queries/overrides.ts`), but only when every author the slice shows is known, so that an opt-out can remove it: the opening post's author is known only from page 1 of the thread, and a quote's only when readers agree on it. `gold sample` draws only replies whose slice can be kept, and `gold submit` exits 1 when a label was saved without one. A correction made for a single case (`override` without `gold`) is scored apart as a regression case.
- Feedback triage. Each report names a label and one reason, which tells where to look: `term_wrong` is the glossary data, `stance_wrong` the prompt or the thresholds in `src/aggregate.ts`, `outdated` the periods in `src/periods.json`. Count them per label:

  ```sql
  select label, reason, count(*) as reports, count(distinct install) as installs
  from feedback
  group by label, reason
  order by installs desc;
  ```

  Feedback is keyed by the label's text, so renaming an entity or rewording a label detaches the reports already filed.

## Seeding a cold start

The extension only uploads what readers view, so a new table starts empty. The operator fills it with the scripts below. They automate reading NGA, and their outputs (`uids.json`, `history.json`, `pids.json`) hold uids and pids of real accounts: they are listed in `.gitignore` and must never be committed. Pacing and options are documented at the top of each script.

1. With the server running, read the boards' recently active threads in a guest browser that has the extension loaded; it parses and uploads them as it does for a reader:

   ```sh
   cd extension
   node scripts/seed.ts --server http://localhost:7457
   ```

   The browser profile under `--home` is one install: rerunning with the same home resumes. The script prints the install id; add it to `TRUSTED_INSTALLS` and restart the server.

2. Readers seen this way have mostly posted once, which is not enough evidence across threads. To add their other replies, list whom to look up, with the same `DATABASE_URL`, `QUORUM` and `TRUSTED_INSTALLS` as the server:

   ```sh
   cd server
   node scripts/history.ts uids > uids.json
   ```

3. In an ngabbs.com tab logged in with the operator's own account, used for nothing else, run `extension/scripts/history.js` as its header describes and save the result as `server/history.json`. This reads `searchpost`, NGA's most throttled endpoint, so any throttling falls on that account; the script paces itself and resumes after the tab is closed.

4. Drop replies with a version that reached quorum. A single untrusted observation or conflicting versions may still need a visit. Run `unseen` with the server's `QUORUM` and `TRUSTED_INSTALLS`, then let the guest browser open the pages holding the remaining replies. Reuse the same file to resume a partial run. Regenerate it to retry replies still below quorum.

   ```sh
   cd server
   node scripts/history.ts unseen history.json > pids.json
   cd ../extension
   node scripts/seed.ts --server http://localhost:7457 --pids ../server/pids.json
   ```

5. Classify the backlog. Keep `ANTHROPIC_API_KEY` unset so the online classifier does not start on it, and have the local classifier take the replies of the most active authors, as many as it can, and the replies with pictures:

   ```sh
   cd server
   node scripts/op.ts run --classifier gpt-6.2-sol@low --authors <n> --slices 1000
   node scripts/op.ts run --classifier gpt-6.2-sol@low --scope images --slices 1000
   ```

   Then restart the server with the key; the online classifier takes the rest.
