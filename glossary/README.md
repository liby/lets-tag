# Glossary

The words posts use for players, coaches and teams, and the context words (fan groups, regions, phrases, emoticons) the model needs to read a reply. The server uses it to find whom a reply talks about and to explain the words it finds to the model.

| File | |
|---|---|
| `entities.jsonl` | who can carry a label: one player, coach or team per line, edited by hand |
| `terms.jsonl` | how posts refer to them, plus context-only words: one entry per line, edited by hand |
| `chu_words.json` | everyday two-character words with 处 (jieba dictionary frequency ≥ 3), which never carry the 「处」 slur suffix |
| `build.py` | validates the three files above and generates `glossary.json` |
| `glossary.json` | generated classifier glossary, read at startup |
| `words.json` | hand-edited, space-separated game terms, memes and sentence patterns for the public word cloud, read at startup without changing classifier inputs |

## `entities.jsonl`

```json
{"id": "t:sn", "name": "SN", "desc": "Suning，WBG 英雄联盟分部的前身（LPL 2017–2021，2021 年 11 月更名 WBG）", "successor": "t:wbg"}
```

| Field | |
|---|---|
| `id` | `t:` for a team, `p:` for a person, then lowercase letters and digits. Classifications store it as the candidate key, so it never changes and is never reused. |
| `name` | the official name, the only text a label shows. Changing it changes the label's wording and detaches the disputes filed against it. |
| `desc` | tells the model who this candidate is. |
| `successor` | optional: the `id` of the team this one was renamed into. A renamed team and its successor count as one team. |

## `terms.jsonl`

```json
{"term": "左手", "aliases": ["金左手", "黄金左手"], "entity": "p:knight", "kind": "player", "refers_to": "Knight (卓定)", "usage_hint": "", "tone": "neutral", "tone_source": "model", "sources": ["https://yanfa.lol/meme/zuoshou"]}
```

| Field | |
|---|---|
| `term`, `aliases` | the written forms. Matching ignores case; Latin IDs of four or more characters also match with or without spaces (`the shy`). |
| `entity` | optional: the `entities.jsonl` id these forms name. Without it the entry is context only: it is explained to the model but never becomes a candidate. |
| `kind` | `player`, `player_id`, `coach`, `team`, `fan_group`, `region`, `phrase`, `emoticon`, `role` or `account_behavior`. |
| `refers_to`, `usage_hint` | what the forms mean and how they are used; the model reads them. |
| `tone` | optional: how the forms are meant, `insult`, `reclaimed` (梗称, a joking nickname) or `neutral`; absent, the gloss gives no tone. It describes the word, never the author's side. |
| `tones` | optional: a different tone for single forms, keyed by form (`{"胎手": "insult"}`). |
| `tone_source` | who set `tone`: `maintainer`, `review` (a sourced review), `model` (a model pass, not reviewed), `derived` (official IDs are neutral) or `unrated`. |
| `tone_reason` | optional: why. |
| `needs_context` | optional: forms that are also everyday words. Such a form counts only when the same title, reply and quote also name its entity another way; on a context-only entry it is never used. |
| `sources` | public pages that document the term, or `maintainer`. |

## What the build does

For every form of every entry, lowercased, `build.py` writes one matcher to `glossary.json` with a gloss for the model: `refers_to`, the tone, then `usage_hint`, cut at a 「；」 so that it stays within `MAX_GLOSS` characters when it can. Also:

- every entity is matched by its official name, and an official name carries no tone in its gloss;
- a single-character form needs context;
- digits-only forms and a team's name followed by 粉 or 粉丝 are not forms.

It refuses to write anything, and lists every problem, when:

- a required field is missing: `name` or `desc` of an entity, `term`, `aliases`, `kind` or `refers_to` of a term;
- an `id` is used twice or does not have the shape above;
- a `successor` is not a listed team, belongs to a person, or leads back to itself;
- an `entity` is not in `entities.jsonl`;
- a `tone` or `tones` value is not one of the three tones, or a `tone_source` is not one of the five sources;
- a key of `tones` or `needs_context` is not a form of the same entry;
- a form, compared lowercased and without spaces, appears in two entries, or another entry holds an entity's official name;
- a form appears twice in one entry, compared lowercased (spellings that differ only in spaces, such as `就是Kellin` and `就是 Kellin`, stay: matching is exact);
- a line has a field not listed here.

## Editing

Edit `entities.jsonl` or `terms.jsonl`, then rebuild and commit the data together with the generated file:

```sh
uv run python glossary/build.py
```

The script needs only the Python standard library. CI rebuilds and fails when `glossary/` then differs from the commit.

The version is `g` and the first 8 hex digits of the SHA-256 of the generated content. A new version asks the classifiers again about every reply still on file whose candidates or matched entries it changes, and the hot replies still in view. Collect edits and change the glossary in batches.

`sources` cite public pages about the term. Links that point at an ordinary poster are not accepted: forum profile pages, NGA thread-and-floor links, posts on a personal Weibo account.

Not accepted in the glossary at all:

- entries keyed by user id: it describes words, not posters;
- label wording tables: a label shows the entity's `name`;
- thresholds or other parameters: they are constants in the server code;
- prompt text, which belongs in `server/src/prompt.ts`;
- remote URLs to load entries from: the server reads both files from its own image.
