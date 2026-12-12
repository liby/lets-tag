# Let's Tag maintenance

Coding agents maintain this repository, and it is public. `README.md` is the installation guide and links to the privacy policy at `docs/privacy.md`. Keep its 「隐私和数据」 heading for existing store links. `docs/development.md` covers builds and tests. `docs/design.md` owns the product rules, `server/README.md` owns running, deploying and operating the server, and `glossary/README.md` owns the glossary format.

## Before committing

Check the staged diff: real thread or reply text, real NGA uids, pids and tids, saved pages, operator script outputs, label tables, database dumps and keys never enter the repository, not even in a test, comment or commit message. Tests and fixtures use invented data.

A change to what the extension uploads, what is sent to a model, or how long the server keeps it updates 「隐私和数据」 in `README.md`, `docs/privacy.md`, the welcome page's summary (`extension/entrypoints/welcome/`) and the store answers in `extension/store/listing.md` in the same change: they are promises readers rely on, and the store rejects or removes an extension whose disclosure does not match what it does. A change to a product rule updates `docs/design.md`, which states each rule once with its reason and names the constant that holds any number.

`README.md` and `docs/` are written in Chinese; `server/README.md`, `glossary/README.md`, code comments and commit messages in English. Use Conventional Commits.

## Production

Pushing to `main` deploys the server to production on Railway, and the new server applies pending migrations in `server/drizzle/` to the production database at startup. The production database has no automatic backups, so ask the maintainer before pushing a migration that drops or rewrites data. Before pushing, run `pnpm typecheck` and `pnpm test` with `TEST_DATABASE_URL` set, so that the PostgreSQL tests run too (`server/README.md`).

Classification costs the maintainer money or quota. The server's online classifier and the `claude-*` classifiers of `server/scripts/op.ts` bill the maintainer's Anthropic account; the `gpt-*` classifiers draw on the maintainer's ChatGPT subscription, which their other work shares. Setting `ANTHROPIC_API_KEY` or raising `HAIKU_*` on the server, and starting an `op.ts run` or `eval`, need the maintainer's go-ahead. Run `gpt-*` classifiers with `--jobs` 2 to 4: at 8 the subscription returned 429 for about ten minutes at a time and blocked the maintainer's other sessions.

## Releasing the extension

The extension's API origin is fixed at build time by `WXT_API_BASE` and becomes a host permission, so a store build without it talks to `localhost`, and a new origin makes Chrome disable the installed extension until each reader accepts the new permission. Build store packages with `WXT_API_BASE=https://server-production-f3ad0764.up.railway.app pnpm -C extension zip` after raising `version` in `extension/package.json`. Submitting to a store is the maintainer's decision.
