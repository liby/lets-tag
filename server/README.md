# Let's Tag server

Run one Node.js process. It serves the API, classifies replies, rebuilds the shared table and purges expired text. It never contacts NGA.

## Environment

Defaults are in `loadConfig` (`src/config.ts`).

| Variable | Meaning |
|---|---|
| `DATABASE_URL` | Required. PostgreSQL connection string |
| `SECRET` | Required. HMAC key for challenges, install tokens and read tokens. Rotation invalidates all three |
| `PORT` | Listening port |
| `QUORUM` | Distinct installs required to confirm the same reply version or the same nickname for a uid, from 1 to `MAX_OBSERVERS` |
| `TRUSTED_INSTALLS` | Comma-separated install IDs from seed runs. Check [which reports depend on a trusted ID](../docs/design.md#共享表和防投毒) before removing it. |
| `POW_DIFFICULTY` | Leading zero bits of `sha256(challenge + nonce)` an install must find, 0–256. Each bit doubles the client's work |
| `TURNSTILE_SECRET` | Server-side key for verifying Turnstile responses |
| `WEB_ORIGINS` | Comma-separated origins for read tokens and user lookups. Defaults to `https://liby.github.io`. HTTP on `localhost` and `127.0.0.1` is also allowed on any port |
| `COLLECT` | Set to `off` to tell clients to stop uploading in lookup responses and discard incoming observations |
| `IP_HEADER` | Header carrying the client IP behind a proxy. Unset uses the socket address |
| `ANTHROPIC_API_KEY` | Enables online classification with Claude Haiku. Leave unset for local classification only |
| `HAIKU_DAILY_USD` | Set the online classifier’s budget in US dollars. Allow for [monthly limits and reserved costs](../docs/design.md#重判和排队). |
| `OPERATOR_TOKEN` | Bearer token of the operator routes (`/op/v1`, `src/op.ts`). Leave unset to disable them |

Raising `QUORUM` or removing a trusted install can hide a nickname. The server keeps every nickname that ever qualified, even if it no longer meets the current threshold.

## Run

```sh
DATABASE_URL=postgres://… SECRET=dev pnpm -C server dev
```

At startup the server applies [pending migrations](#schema) and reads [two glossary files](../glossary/README.md).

Build the image from the repository root.

```sh
docker build -f server/Dockerfile .
```

## Test

```sh
pnpm -C server test                                   # unit tests; the database tests are skipped
TEST_DATABASE_URL=postgres://… pnpm -C server test    # plus the PostgreSQL tests
```

The PostgreSQL tests create a database of their own and drop it afterwards, so the role in `TEST_DATABASE_URL` needs `CREATEDB`.

## Schema

Only `src/db/` accesses the database. Edit `src/db/schema.ts` and run `pnpm -C server db:generate --name <change>`. Review the SQL in `drizzle/` before committing. If drizzle-kit interprets a rename as a dropped column, applying the migration can destroy data.

Never edit or delete a migration that a deployed database has applied. The server refuses to start if the applied migrations differ from `drizzle/`.

## Deploy on Railway

1. Add PostgreSQL and the service to the same project. Use the repository root so the image can copy `shared/` and `glossary/`.
2. Set the health check to `/healthz`. Keep one replica. Rate limits, worker backoff and table generation are per process. A second replica would double the limits and pay twice for the same replies.
3. Set `RAILWAY_DOCKERFILE_PATH=server/Dockerfile`, `DATABASE_URL=${{Postgres.DATABASE_URL}}`, `SECRET` (a long random string) and `QUORUM`. Set `IP_HEADER=x-real-ip` to read the client address from Railway’s edge. Add `TRUSTED_INSTALLS`, `OPERATOR_TOKEN` and `ANTHROPIC_API_KEY` as needed.
4. After the first healthy deploy, generate a public domain without specifying a port. Railway supplies `PORT` and routes to the listening port. Build the extension with `WXT_API_BASE=https://<that domain>`.

## User lookups

When migrating from table downloads to lookups, deploy the new clients with the server. Dropping `card_changes` breaks table downloads and hot reply lookups by URL for older clients. Keep the Turnstile secret on the server. When moving the web page, update both `WEB_ORIGINS` and the hostnames configured in Turnstile.

Turnstile must report success on an allowed hostname. For local development, a successful response marked `metadata.result_with_testing_key: true` by Cloudflare skips the hostname check. A missing, invalid, expired or reused token or a hostname mismatch returns `turnstile_failed`. Other failures, including a missing secret, network error, timeout or non-2xx response, return `turnstile_unavailable` so the client can switch to proof of work. If the server logs `invalid-input-secret`, check `TURNSTILE_SECRET`.

Lookups return 503 `not_ready` until the first index build succeeds. After a failed first build, the server retries every 30 seconds (`TABLE_RETRY_MS` in `src/main.ts`). Once the index is ready, builds run every `TABLE_EVERY_MS`. If a build fails, lookups keep using the previous index. Opt-outs take effect immediately.

The first lookup with an older, unscoped read token returns 401. Both clients request a new token automatically. The server uses the browser origin to assign a quota, not to authenticate the extension. Counters are local to one server process and reset on restart.

Keep request bodies and authorization headers out of logs. The server sends the visitor’s IP and Turnstile response to Cloudflare for verification. Distinguish [expired read tokens](../docs/design.md#查询成分) from rate limits. On HTTP 429, wait the number of seconds in `Retry-After` before retrying.

## Operating rules

- After a parser fix, re-collect the affected pages. Earlier versions can still win if more installs reported them.
- Before changing classifiers, check [how the server chooses a result](../docs/design.md#一条回复怎么分类). Operator routes accept only IDs in `CLASSIFIERS` (`src/classifiers.ts`). Removing an ID excludes its results from the next table but keeps them in storage.
- Batch prompt edits. Put the new version first in `REPLY_PROMPTS`. It becomes `PROMPT_VER` for ordinary replies. This queues replies meeting `RECLASSIFY_MIN_STANCE` and counts new results as they arrive. A glossary change only requeues replies with changed candidates or entries.
- Bump `HOT_PROMPT_VER` for title or hot reply prompt changes and `RULE_VER` for changes to card computation.

### Local classification

Use `scripts/op.ts` for classification and corrections. Its header lists the commands. Set `LETS_TAG_SERVER` and inject `OPERATOR_TOKEN` from a secret manager to keep it out of the shell.

Get [maintainer approval](../AGENTS.md#production) before `run` or `eval`. The `gpt-*` classifiers use `codex exec` with the signed-in ChatGPT account. The `claude-*` classifiers use the Anthropic API. Inject `ANTHROPIC_API_KEY` the same way and cap each run with `--max-usd`.

Both fetch pictures from NGA's image host. Conversion requires macOS `sips`, so other platforms send no pictures. The online worker skips picture-only replies. Use `run --scope images` for replies whose pictures no classifier at the selected rank or higher has seen.

### Evaluation

1. Run `gold sample`. It lists skipped replies and threads whose first page needs a visit. Label the draw file in place. Each entry includes the picture addresses for its context.
2. Run `gold submit`. Exit code 1 can mean a label was saved without its context. The server can retain a sample past the text purge only when it can identify every author, so it can delete the sample if any of them opts out. It needs page 1 to identify the thread starter and matching reports to identify quoted authors. Only eligible samples enter the draw. The limit is `MAX_ITEMS` in `src/db/queries/overrides.ts`.
3. With the maintainer’s approval, run `eval --classifier <id>`. Compare the new results with stored classifications. Check strong stances the reviewer reversed or found unsupported, agreement on sarcasm and attacks, how often a single reply earns a 实锤 label and how many replies with pictures the classifier saw in full. The report scores individual corrections (`override` without `gold`) separately from random samples.

With approval, add `--target-strength` to `eval --classifier` to test whether the author directs strong emotion at each target. This experiment keeps the regular input and schema. It cannot run under `run` or save answers. The stored and fresh reports use the same limit and exclude withdrawals. Missing answers count against recall.

### Replay a card

Run `node scripts/audit.ts < request.json > comparison.jsonl` from `server/` against an isolated database with the same quorum settings and glossary. The transaction is read-only. Keep both files outside the repository. They contain account and reply identifiers. Delete them after review.

Start with `{"uids":[1,2]}` or use `{"uids":"all"}` for a full rebuild. Each line covers one author and period. Check `nameSeen` and `nameQualified` separately. The audit skips opted-out authors and authors without winning replies in the retention window. Compare requested and returned counts before interpreting coverage.

Inspect the original reply and its context with `op.ts show`. Check who wrote the quoted text, whether the classifier saw the images and which target the author evaluated. Compare independent threads, repeated arguments and praise for earlier seasons. A denial can flag a case for review without deciding its label.

To isolate strength, add a `changes` array to the request. Each entry takes `pid`, `version` from the audit, the entity `key` and a proposed `strength` from 0 to 1. A changed winning version or effective reading invalidates the edit. No model runs. The script checks the affected authors' cards against a full rebuild of the selected cohort.

Compare `a` and `b` within each period. The latest row also includes `current` with the full cards, which may fall back to an earlier period. `replies` includes duplicates and missing classifications so readers can trace omissions. Only the earliest classified copy of a text counts across periods.

### Compare two prompts without editing scores

From `server/`, prepare a JSON array of reply IDs outside the repository. Check the text and context for personal details. The filter rejects unknown authors, images and common identifiers but cannot catch every name. Keep the plan, readings and audit output private.

```sh
node scripts/op.ts prepare < "$work/ids.json" > "$work/plan.json"
node scripts/op.ts compare --classifier gpt-6.2-sol@low --jobs 2 --limit 10 < "$work/plan.json" > "$work/readings.json"
node scripts/audit.ts < "$work/readings.json" > "$work/comparison.jsonl"
```

Only run `compare` after approval for the batch and model. It checks the context against the plan once before each pair. Both calls use that snapshot and check withdrawals separately. The example allows up to ten replies. Nothing is submitted to the classification table.

The audit compares the current prompt (A) with the target-strength prompt (B). It uses fresh strengths only where both directions agree with the stored positive or negative stance. It counts direction changes separately. Set `uids` in the readings to `"all"` to include unaffected authors. Use independent judgments to assess accuracy.

### Score a blinded comparison

Freeze independent judgments before looking at either prediction. Use separate files for random authors, diagnostic cases and a later time window. Keep authors and threads out of other splits. Fill `gold` per author and period with an array of labels such as `[{"name":"A","dir":1,"tier":2}]`. Use `[]` for no stance and `null` for unknown. Tier 2 requires human confirmation of both direction and strength.

Run `node scripts/paired.ts < comparison.jsonl` on each file. It scores period labels and counts card-only hints separately. It resamples connected authors and threads together 10,000 times. `delta95` gives paired 95% intervals for B minus A. Missing denominators leave the relevant interval unknown.

For `numericalChecks` to pass, the lower bound for macro F1 improvement must exceed zero. Support recall, opposition recall and the share of judged authors with a correct label may each lose at most two percentage points at the lower bound. Confirmed tier 2 precision needs a lower bound of at least 95%. For perfect precision use the exact lower bound with one success per independent group.

Require both random and later samples to pass. Stop on a new reversed tier 2 label, a quote attributed to the wrong speaker or evidence linked to the wrong author. Check the last two by hand. Review gains and losses on indirect defenses, jokes and comparisons separately before changing the production prompt.

### Feedback

Each report names a label and one reason, which tells where to look. `term_wrong` is the glossary data, `stance_wrong` the prompt or the thresholds in `src/aggregate.ts`, `outdated` the periods in `src/periods.json`. Count reports per label.

```sql
select label, reason, count(*) as reports, count(distinct install) as installs
from feedback
group by label, reason
order by installs desc;
```

Feedback is keyed by the label's text, so renaming an entity or rewording a label detaches the reports already filed.

## Seeding a cold start

The extension only uploads what readers view, so a new table starts empty. Use the scripts below to populate it. They automate reading NGA, and their outputs (`uids.json`, `history.json`, `pids.json`) hold uids and pids of real accounts. Keep these ignored files out of commits. Pacing and options are documented at the top of each script.

1. With the server running, read the boards' recently active threads in a guest browser that has the extension loaded. It parses and uploads the pages as it does for a reader.

   ```sh
   cd extension
   node scripts/seed.ts --server http://localhost:7457
   ```

   The browser profile under `--home` is one install. Reuse it to resume. The script prints the install id. Add it to `TRUSTED_INSTALLS` and restart the server.

2. Readers seen this way have mostly posted once, which is not enough evidence across threads. To add their other replies, list whom to look up, with the same `DATABASE_URL`, `QUORUM` and `TRUSTED_INSTALLS` as the server.

   ```sh
   cd server
   node scripts/history.ts uids > uids.json
   ```

3. In an ngabbs.com tab logged in with the operator's own account, used for nothing else, run `extension/scripts/history.js` as its header describes and save the result as `server/history.json`. This reads `searchpost`, NGA's most throttled endpoint, so any throttling falls on that account. The script paces itself and resumes after the tab is closed.

4. Drop replies with a version that reached quorum. A single untrusted observation or conflicting versions may still need a visit. Run `unseen` with the server's `QUORUM` and `TRUSTED_INSTALLS`, then let the guest browser open the pages holding the remaining replies. Reuse the same file to resume a partial run. Regenerate it to retry replies still below quorum.

   ```sh
   cd server
   node scripts/history.ts unseen history.json > pids.json
   cd ../extension
   node scripts/seed.ts --server http://localhost:7457 --pids ../server/pids.json
   ```

5. Get [approval for local classification](#local-classification). Leave `ANTHROPIC_API_KEY` unset to keep the online worker off the backlog. Start with the most active authors, then process as many replies as possible, including replies with pictures.

   ```sh
   cd server
   node scripts/op.ts run --classifier gpt-6.2-sol@low --authors <n> --slices 1000
   node scripts/op.ts run --classifier gpt-6.2-sol@low --scope images --slices 1000
   ```

   With [approval](../AGENTS.md#production), restart the server with the key so the online classifier takes the rest.
