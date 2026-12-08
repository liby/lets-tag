"""Validate entities.jsonl and terms.jsonl and generate glossary.json, the only glossary file the server reads."""
import hashlib, json, pathlib, re, sys

DIR = pathlib.Path(__file__).parent
# How a name is meant, told to the model with the gloss.
TONES = {"insult": "侮辱", "reclaimed": "梗称", "neutral": "中性"}
TONE_SOURCES = {"maintainer", "review", "model", "derived", "unrated"}
ENTITY_FIELDS = {"id", "name", "desc", "successor"}
TERM_FIELDS = {"term", "aliases", "entity", "kind", "refers_to", "usage_hint", "tone", "tones", "tone_source", "tone_reason",
               "needs_context", "sources"}
MAX_GLOSS = 120


def read_jsonl(name):
    return [(n, json.loads(line)) for n, line in enumerate(open(DIR / name, encoding="utf-8"), 1)]


def norm(form):
    """Key for the duplicate-form check: case and every space ignored."""
    return form.strip().lower().replace(" ", "")


def gloss(parts):
    """Whole 「；」-separated clauses up to MAX_GLOSS characters, at least the first."""
    clauses = "；".join(p for p in parts if p).split("；")
    out = clauses[0]
    for c in clauses[1:]:
        if len(out) + 1 + len(c) > MAX_GLOSS:
            break
        out += "；" + c
    return out


errors = []
entity_rows = read_jsonl("entities.jsonl")
term_rows = read_jsonl("terms.jsonl")

entities = {}
for n, e in entity_rows:
    where = f"entities.jsonl:{n}"
    if extra := set(e) - ENTITY_FIELDS:
        errors.append(f"{where}: unknown fields {sorted(extra)}")
    if not re.fullmatch(r"[tp]:[a-z0-9]+", e.get("id", "")):
        errors.append(f"{where}: id {e.get('id')!r} is not t: or p: followed by lowercase letters and digits")
    elif e["id"] in entities:
        errors.append(f"{where}: id {e['id']} is already used")
    elif not e.get("name") or not e.get("desc"):
        errors.append(f"{where}: name and desc are required")
    else:
        entities[e["id"]] = e
for key, e in entities.items():
    seen = [key]
    while (nxt := entities[seen[-1]].get("successor")) is not None:
        if nxt not in entities or not nxt.startswith("t:") or not key.startswith("t:"):
            errors.append(f"entities.jsonl: {seen[-1]} has successor {nxt}, which is not a listed team, or is not a team itself")
            break
        if nxt in seen:
            errors.append(f"entities.jsonl: successor cycle {' -> '.join(seen + [nxt])}")
            break
        seen.append(nxt)
if errors:
    sys.exit("\n".join(errors))

# "BLG粉" is how anyone names a team's fans, not a nickname.
plain_fan_labels = {norm(e["name"]) + suffix for key, e in entities.items() if key.startswith("t:") for suffix in ("粉", "粉丝")}
owner = {}  # normalized form -> the entry that holds it


def claim(form, where):
    if owner.setdefault(norm(form), where) != where:
        errors.append(f"{where}: form {form!r} is also in {owner[norm(form)]}")


forms = []
named = set()
for n, t in term_rows:
    where = f"terms.jsonl:{n}"
    if extra := set(t) - TERM_FIELDS:
        errors.append(f"{where}: unknown fields {sorted(extra)}")
    if not (t.get("term") and t.get("kind") and t.get("refers_to") and isinstance(t.get("aliases"), list)):
        errors.append(f"{where}: term, aliases, kind and refers_to are required")
        continue
    key = t.get("entity")
    if key is not None and key not in entities:
        errors.append(f"{where}: entity {key} is not in entities.jsonl")
    tones = t.get("tones", {})
    for tone in [*([t["tone"]] if "tone" in t else []), *tones.values()]:
        if tone not in TONES:
            errors.append(f"{where}: tone {tone!r} is not one of {sorted(TONES)}")
    if "tone_source" in t and t["tone_source"] not in TONE_SOURCES:
        errors.append(f"{where}: tone_source {t['tone_source']!r} is not one of {sorted(TONE_SOURCES)}")
    lowered = [s.strip().lower() for s in [t["term"], *t["aliases"]]]
    for field in ("tones", "needs_context"):
        if missing := [s for s in t.get(field, []) if s.lower() not in lowered]:
            errors.append(f"{where}: {field} names {missing}, which are not forms of this entry")
    if len(set(lowered)) < len(lowered):
        errors.append(f"{where}: a form is listed twice, differing only in case")
    tones = {s.lower(): tone for s, tone in tones.items()}
    needs_context = {s.lower() for s in t.get("needs_context", [])}
    official = entities[key]["name"].lower() if key in entities else None
    for s in lowered:
        if not s or s.isdigit() or norm(s) in plain_fan_labels:
            continue
        claim(s, where)
        named.add((norm(s), key))
        tone = tones.get(s, t.get("tone"))
        forms.append({"form": s, "entity": key, "term": t["term"],
                      # A single character is too often part of an unrelated word.
                      "needs_context": len(s) < 2 or s in needs_context,
                      # An official name says nothing about the writer's attitude.
                      "gloss": gloss([t["refers_to"], f"称呼：{TONES[tone]}" if tone in TONES and s != official else "", t.get("usage_hint")])})
for key, e in entities.items():  # every entity is also matched by its official name
    if (norm(e["name"]), key) not in named:
        claim(e["name"], f"the official name of {key}")
        forms.append({"form": e["name"].lower(), "entity": key, "term": e["name"], "needs_context": False, "gloss": e["desc"]})

if errors:
    sys.exit("\n".join(errors))

forms.sort(key=lambda f: (-len(f["form"]), f["form"]))
out_entities = {key: {k: v for k, v in e.items() if k != "id"} for key, e in sorted(entities.items())}
# Everyday two-character words with 处 (jieba dictionary frequency >= 3): 「盗处」 after a name's character is the 畜
# slur, 「无处」「处理」 are not.
chu_words = sorted(json.loads((DIR / "chu_words.json").read_text(encoding="utf-8")))
body = json.dumps({"entities": out_entities, "forms": forms, "chu_words": chu_words}, ensure_ascii=False, sort_keys=True)
out = {"version": "g" + hashlib.sha256(body.encode()).hexdigest()[:8], **json.loads(body)}
with open(DIR / "glossary.json", "w", encoding="utf-8") as f:
    json.dump(out, f, ensure_ascii=False, indent=1)
print(len(entities), "entities,", len(forms), "forms,", out["version"])
