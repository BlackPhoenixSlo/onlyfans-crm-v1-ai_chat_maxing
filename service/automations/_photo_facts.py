"""service/automations/_photo_facts.py — the canon slots a fan can check against
her photos (`PERSONA_FACTS_FROM_PHOTOS`: looks, tattoos, pets).

No vision call: the vault describer already wrote a sentence per photo, so this
reads those (photos only: the reply counts photos, and a video's text is a summary). One text call groups the sentences (a second call per Enrich
press, after the persona one, and only when some feature has enough photos), and
CODE decides what counts — a feature needs `MIN_SIGHTINGS` separate media whose own
sentences state THAT feature, because the describer sees one still at a time and
misreads some (one item in 1,594 gave a creator a face tattoo she does not have).

Proposes only. An empty slot means "not seen enough", never "she has none".

Also reports where the persona and the photos DISAGREE. Found live: a persona named
two dog breeds and the chat told fans so, while the "with my dogs" photo it sends
shows a different breed.
"""
from __future__ import annotations

import json
import re

from sqlalchemy import func, or_, select

import llm_client                   # call .chat at runtime so tests can patch it
import vault_scripts
from db.engine import get_session
from db.models import VaultItem
from jsonsafe import load_dict

from ._voice import pronouns

MIN_SIGHTINGS = 3
_PER_FEATURE = 40           # newest sentences per feature; hair alone has hundreds
_CLIP = 240

# feature → (slot, the words that make a sentence evidence for it)
_FEATURES: dict[str, tuple[str, re.Pattern[str]]] = {
    "hair": ("looks", re.compile(
        r"\b(blonde?|brunette|redhead|(brown|black|dark|red|pink|grey|gray|auburn|"
        r"curly|wavy)[\w\s,-]{0,20}hair)\b", re.I)),
    "eyes": ("looks", re.compile(r"\b(blue|green|brown|hazel|gr[ae]y)[- ]eye(s|d)\b", re.I)),
    "piercing": ("looks", re.compile(r"\bpierc(ing|ings|ed)\b", re.I)),
    "marks": ("looks", re.compile(r"\b(freckle[sd]?|birthmark|dimples?|beard|mustache)\b", re.I)),
    "tattoo": ("tattoos", re.compile(r"\btattoo(s|ed)?\b", re.I)),
    "pet": ("pets", re.compile(
        r"(?<!hot )\b(dogs?|pupp(y|ies)|retriever|cats?|kittens?|horses?)\b"
        r"(?![- ](ears?|eared|shaped|style|costume|print))", re.I)),
}
# Which feature a model's `fact` / conflict text is about — looser than the
# sentence patterns above, since the model writes "long hair", not "brown hair".
_TOPIC: dict[str, re.Pattern[str]] = {
    "hair": re.compile(r"hair|blond|brunette|redhead", re.I),
    "eyes": re.compile(r"\beye", re.I),
    "piercing": re.compile(r"pierc", re.I),
    "marks": re.compile(r"freckle|birthmark|dimple|beard|mustache", re.I),
    "tattoo": re.compile(r"tattoo", re.I),
    "pet": re.compile(r"\b(dogs?|pupp(y|ies)|retrievers?|cats?|kittens?|horses?|pets?)\b", re.I),
}
# Words in a fact that say nothing about WHICH feature it is (and left/right,
# which mirror selfies flip), so they are not asked of the cited sentences.
_GENERIC = frozenset(
    "small little tiny large big long short medium left right upper lower on the a an "
    "of and with in at her his near side one two three four several multiple few some "
    "visible natural colour color no not has have show shows photo photos different "
    "breed kind".split())
# Bare feature nouns: they name WHICH feature, not its value. Value words that are
# also topic words ("blonde", "cat") must stay, or brown-hair photos back "blonde hair".
_FEATURE_NOUNS = frozenset(
    "hair eye eyes eyed tattoo tattoos tattooed piercing piercings pierced pet pets".split())
_SQL_WORDS = ("blond", "brunette", "redhead", "hair", "eye", "pierc", "freckle",
              "birthmark", "dimple", "beard", "mustache", "tattoo",
              " dog", "pupp", "retriever", " cat", "kitten", " horse")
_SENTENCE_RE = re.compile(r"(?<=[.!?])\s+")


async def _evidence(account_id: str) -> dict[str, dict[int, str]]:
    """feature → {media_id: the sentences that state it}, solo media only — with a
    partner in frame the tattoo may be the partner's."""
    text = func.coalesce(VaultItem.description, "") + " " + func.coalesce(
        VaultItem.video_description, "")
    async with get_session() as s:
        rows = (await s.execute(
            select(VaultItem.media_id, text, VaultItem.ai_fields_json)
            .where(VaultItem.account_id == account_id,
                   VaultItem.kind == "photo",
                   VaultItem.removed_at.is_(None),
                   func.json_extract(VaultItem.ai_fields_json, "$.people_count") == 1,
                   or_(*(text.ilike(f"%{w}%") for w in _SQL_WORDS)))
            .order_by(VaultItem.media_id.desc())
        )).all()
    out: dict[str, dict[int, str]] = {}
    for media_id, body, raw_fields in rows:
        fields = load_dict(raw_fields)
        # SQL's json_extract reads `true` as 1; a count of one can still carry a partner.
        if type(fields.get("people_count")) is not int or not vault_scripts.is_solo(fields):
            continue
        for sentence in _SENTENCE_RE.split(body.strip()):
            for name, (_slot, rx) in _FEATURES.items():
                seen = out.setdefault(name, {})
                if len(seen) >= _PER_FEATURE and media_id not in seen:
                    continue
                if rx.search(sentence) and sentence not in seen.get(media_id, ""):
                    seen[media_id] = f"{seen.get(media_id, '')} {sentence}".strip()[:_CLIP]
    return {k: v for k, v in out.items() if v}


def _system(voice: object) -> str:
    p = pronouns(voice)
    return (
        "You are given sentences describing photos of ONE adult creator, newest "
        f"first, each with its photo id, and {p.possessive} written profile. List the "
        f"lasting features of {p.possessive} body, and {p.possessive} pets, that the "
        "sentences state. Respond with a SINGLE JSON object:\n"
        '{"looks": [{"fact": "", "ids": []}], "tattoos": [{"fact": "", "ids": []}], '
        '"pets": [{"fact": "", "ids": []}], '
        '"conflicts": [{"profile": "", "photos": "", "ids": []}]}\n'
        "RULES:\n"
        "- `looks`: hair colour and length, eye colour, piercings, facial hair, "
        "freckles. `tattoos`: one entry per tattoo, with where it is. `pets`: one "
        "entry per kind of animal, with its breed or colour.\n"
        "- `conflicts`: only where the profile states something about looks, tattoos "
        "or pets that the photos contradict. `profile` is what it says, `photos` what "
        "they show, a few words each. A thing the photos merely do not show is NOT a "
        "conflict.\n"
        "- Take facts from the sentences only, never from the profile.\n"
        "- `ids`: EVERY photo id whose sentence states that feature. Never cite an "
        "id that does not.\n"
        "- One entry per feature. Merge different wordings of the same one; for the "
        "side of the body use the side most photos give (mirror selfies flip it).\n"
        "- If hair changed over time, give only the newest.\n"
        "- `fact` is 2 to 6 plain words, no pronouns: \"long brown hair\", \"small "
        "tattoo on left hip\". Never add a design, meaning or colour nobody states.\n"
        "- Skip clothes, makeup, nails, jewellery that is not a piercing, body "
        "size, age and ethnicity. Skip a tattoo on a hand that is touching "
        f"{p.possessive} body: it can be someone else's.\n"
        "- Never say a feature is absent. Nothing stated means an empty list."
    )


def _stem(w: str) -> str:
    return w[:-3] + "y" if w.endswith("ies") else w[:-1] if w.endswith("s") else w


def _value_words(claim: str) -> set[str]:
    """The words of a fact that name its value or place ("face", "brown", "rib"),
    cut to a stem so "ribs" finds "ribcage"."""
    out = set()
    for w in re.findall(r"[a-z]+", claim.lower()):
        if w in _GENERIC or w in _FEATURE_NOUNS or len(w) < 3:
            continue
        out.add(_stem(w)[:5])
    return out


def _states_all(stems: set[str], text: str) -> bool:
    toks = [_stem(t) for t in re.findall(r"[a-z]+", text.lower())]
    return all(any(t.startswith(w) for t in toks) for w in stems)


# "no tattoos", "without a dog": the slots are positive sightings only.
_ABSENT_RE = re.compile(r"\b(no|not|none|without|never|lacks?|lacking)\b|n't", re.I)


def _backed(ids: object, claim: str, slots: set[str],
            by_feature: dict[str, dict[int, str]]) -> set[int]:
    """The cited ids whose OWN sentences state the claimed feature (and every value
    or place word the claim names) — or none if fewer than MIN_SIGHTINGS."""
    cited = {int(i) for i in ids if str(i).isdigit()} if isinstance(ids, list) else set()
    if _ABSENT_RE.search(claim):
        return set()
    words = _value_words(claim)
    in_slots = [f for f in by_feature if _FEATURES[f][0] in slots]
    named = [f for f in in_slots if _TOPIC[f].search(claim)]
    for name in named or (in_slots if slots != {"looks"} else []):
        real = {i for i in cited & set(by_feature[name])
                if not words or _states_all(words, by_feature[name][i])}
        if len(real) >= MIN_SIGHTINGS:
            return real
    return set()


async def read(account_id: str, *, profile: dict, voice: object, model: str) -> dict:
    """{"facts": {slot: {"value", "photos"}}, "conflicts": ["…"], "photo_read":
    "ok" | "too_few" | "failed"} — only what enough photos settle. `profile` is the
    persona text and facts to check them against."""
    by_feature = {k: v for k, v in (await _evidence(account_id)).items()
                  if len(v) >= MIN_SIGHTINGS}
    if not by_feature:
        return {"facts": {}, "conflicts": [], "photo_read": "too_few"}
    evidence: dict[str, dict[int, str]] = {}
    for name, seen in by_feature.items():
        slot_seen = evidence.setdefault(_FEATURES[name][0], {})
        for i, t in seen.items():
            if t not in slot_seen.get(i, ""):
                slot_seen[i] = f"{slot_seen.get(i, '')} {t}".strip()[:_CLIP]
    res = await llm_client.chat(
        model=model,
        messages=[{"role": "system", "content": _system(voice)},
                  {"role": "user", "content": json.dumps(
                      {"profile": profile,
                       "photos": {slot: [{"id": i, "text": t} for i, t in seen.items()]
                                  for slot, seen in evidence.items()}},
                      ensure_ascii=False)}],
        purpose="enrich_persona",
        account_id=account_id,
        response_format={"type": "json_object"},
        temperature=0,
    )
    raw = load_dict(res.content)
    if not raw:
        return {"facts": {}, "conflicts": [], "photo_read": "failed"}

    def rows(key: str) -> list:
        return [r for r in raw[key] if isinstance(r, dict)] if isinstance(raw.get(key), list) else []

    facts: dict[str, dict] = {}
    for slot in evidence:
        kept: list[str] = []
        photos: set[int] = set()
        for row in rows(slot):
            fact = str(row.get("fact") or "").strip(" .")
            ids = _backed(row.get("ids"), fact, {slot}, by_feature) if fact else set()
            if ids and len(", ".join([*kept, fact])) <= _CLIP:
                kept.append(fact)
                photos |= ids
        if kept:
            facts[slot] = {"value": ", ".join(kept), "photos": len(photos)}
    conflicts = [
        f"persona says {str(row.get('profile'))[:80]}, photos show {str(row.get('photos'))[:80]}"
        for row in rows("conflicts")
        if row.get("profile") and row.get("photos")
        and _backed(row.get("ids"), str(row["photos"]), set(evidence), {
            # the feature is named by either side; the value must be in what the photos show
            k: v for k, v in by_feature.items()
            if _TOPIC[k].search(f"{row['profile']} {row['photos']}")})]
    return {"facts": facts, "conflicts": conflicts, "photo_read": "ok"}
