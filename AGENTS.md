# Let's Tag maintenance

Coding agents maintain this repository, and it is public.

## Documentation

Write `README.md` and `docs/` in Chinese. Use English for `server/README.md`, `glossary/README.md`, code comments and commit messages.

`README.md` is the installation guide. Keep the 「安装」 heading for the website and 「隐私和数据」 for existing store links. Link to the policy in `docs/privacy.md`.

Write short sentences for NGA readers. Follow 「措辞和样子」 in `docs/design.md` for all reader-facing text, including store copy and share images.

When a product rule changes, update `docs/design.md` in the same change. State each rule once with its reason and name the constant behind each number.

Link to `docs/development.md` for builds and tests, `server/README.md` for server setup, deployment and operations, and `glossary/README.md` for the glossary format.

## Before committing

Check the staged diff and commit message. Never include real thread or reply text, real NGA uids, pids or tids, saved pages, operator script outputs, label tables, database dumps or keys, even in tests or comments. Use invented data for tests, fixtures and screenshots.

Commit only binaries the build or runtime needs. Keep screenshot generators local and link from `README.md` to GitHub issue attachments for screenshots, store images and other showcase media.

If you change what the extension uploads, what a model receives, what the website reveals about an account or how long the server keeps data, update all four disclosures in the same change. The store can reject or remove the extension if its disclosures differ from its behavior.

- 「隐私和数据」 in `README.md`
- `docs/privacy.md`
- The welcome summary in `extension/entrypoints/welcome/`
- The store answers in `extension/store/listing.md`

Use Conventional Commits.

## Production

Pushing to `main` deploys the server to production on Railway, and the new server applies pending migrations in `server/drizzle/` to the production database at startup. The production database has no automatic backups, so ask the maintainer before pushing a migration that drops or rewrites data. Before pushing, run `pnpm typecheck` and `pnpm test` with `TEST_DATABASE_URL` set, so that the PostgreSQL tests run too (`server/README.md`).

Classification costs the maintainer money or quota. The server's online classifier and the `claude-*` classifiers of `server/scripts/op.ts` bill the maintainer's Anthropic account; the `gpt-*` classifiers draw on the maintainer's ChatGPT subscription, which their other work shares. Setting `ANTHROPIC_API_KEY` or raising `HAIKU_*` on the server, and starting an `op.ts run` or `eval`, need the maintainer's go-ahead. Run `gpt-*` classifiers with `--jobs` 2 to 4: at 8 the subscription returned 429 for about ten minutes at a time and blocked the maintainer's other sessions.

## Releasing the extension

The extension's API origin is fixed at build time by `WXT_API_BASE` and becomes a host permission, so a store build without it talks to `localhost`, and a new origin makes Chrome disable the installed extension until each reader accepts the new permission. Build store packages with `WXT_API_BASE=https://server-production-f3ad0764.up.railway.app pnpm -C extension zip` after raising `version` in `extension/package.json`. Submitting to a store is the maintainer's decision.
