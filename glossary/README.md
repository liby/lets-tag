# Glossary

Edit one entry per line in `entities.jsonl` for players, coaches and teams. Use `terms.jsonl` for aliases and context such as fan groups, regions, phrases and emoticons. The server uses these entries to identify candidates and explain terms to the model.

After either change, rebuild from the repository root and commit `glossary.json` with the source edits. The script uses only the Python standard library. CI rebuilds the file and checks for differences.

```sh
uv run python glossary/build.py
```

For the public word cloud, edit `words.json`. Separate game terms, memes and sentence patterns with spaces. The server reads this file and `glossary.json` at startup. Changing `words.json` alone leaves classifier inputs unchanged.

## `entities.jsonl`

```json
{"id": "t:sn", "name": "SN", "desc": "Suning，WBG 英雄联盟分部的前身（LPL 2017–2021，2021 年 11 月更名 WBG）", "successor": "t:wbg"}
```

| Field | |
|---|---|
| `id` | Required. `t:` for a team, `p:` for a person, then lowercase letters and digits. Classifications store it as the candidate key, so it never changes and is never reused. |
| `name` | Required. The official name, the only text a label shows. Changing it changes the label's wording and detaches the disputes filed against it. |
| `desc` | Required. Tells the model who this candidate is. |
| `successor` | Optional. Use the `id` of the team this one was renamed into. A renamed team and its successor count as one team. The chain must never cycle. |

## `terms.jsonl`

```json
{"term": "左手", "aliases": ["金左手", "黄金左手"], "entity": "p:knight", "kind": "player", "refers_to": "Knight (卓定)", "usage_hint": "", "tone": "neutral", "tone_source": "model", "sources": ["https://yanfa.lol/meme/zuoshou"]}
```

| Field | |
|---|---|
| `term`, `aliases` | Both required. Matching ignores case. Latin IDs of four or more characters also match with or without spaces (`the shy`). |
| `entity` | optional: the `entities.jsonl` id these forms name. Without it the entry is context only: it is explained to the model but never becomes a candidate. |
| `kind` | Required. `player`, `player_id`, `coach`, `team`, `fan_group`, `region`, `phrase`, `emoticon`, `role` or `account_behavior`. |
| `refers_to`, `usage_hint` | `refers_to` is required. Add `usage_hint` to explain how the forms are used. The model reads both. |
| `tone` | Optional. Choose `insult`, `reclaimed` (梗称, a joking nickname) or `neutral`. If omitted, the gloss gives no tone. It describes the word, never the author's side. |
| `tones` | Optional. Set a different tone for single forms, keyed by form (`{"胎手": "insult"}`). |
| `tone_source` | who set `tone`: `maintainer`, `review` (a sourced review), `model` (a model pass, not reviewed), `derived` (official IDs are neutral) or `unrated`. |
| `tone_reason` | Optional. Explain the tone. |
| `needs_context` | Optional. List forms that are also everyday words. Such a form counts only when the same title, reply and quote also name its entity another way. It is ignored on a context-only entry. |
| `sources` | public pages that document the term, or `maintainer`. |

## What the build does

`build.py` checks entities first. Fix entity errors before checking terms. Both files reject unknown fields. Keys in `tones` and forms in `needs_context` must belong to the same entry.

- Across entries, forms must be unique after lowercasing and removing spaces. This includes official names.
- Within an entry, case alone cannot distinguish forms. Keep variants that differ in spacing when exact matching needs both.
- The build lowercases forms, adds official names and requires context for single characters. It skips empty forms, digits-only forms and team names followed by 粉 or 粉丝.
- The model sees `refers_to`, tone and `usage_hint`. Official names carry no tone. The build keeps whole clauses separated by 「；」 up to `MAX_GLOSS` characters. It always keeps the first clause, even if longer.
- The build also sorts `chu_words.json`. The server treats 处 in these everyday two-character words (jieba frequency ≥ 3) as part of the word, so it never counts as a slur suffix.

The version is `g` followed by the first 8 hex digits of the generated content’s SHA-256 hash. Batch edits to limit reclassification. A new version requeues stored replies with changed candidates or matched entries, plus hot replies still in view.

`sources` cite public pages about the term. Exclude links to forum profiles, individual NGA posts or personal Weibo posts.

## What to keep out

- Entries keyed by user ID
- Label wording tables
- Thresholds and other server constants
- Prompt text, which belongs in `server/src/prompt.ts`
- Remote data sources. The server reads both files from its own image.
