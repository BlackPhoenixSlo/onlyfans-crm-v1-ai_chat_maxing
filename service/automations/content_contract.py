"""service/automations/content_contract.py — what an ask PROMISED, and how it fails.

The dependency-free leaf of the content lane, in the same role `pack_claim` plays
for the pack lane: the two shapes (`Contract`, `Resolution`) and the typed
refusals that both the PROMPTS layer and the RESOLVER need to name.

It lives apart from either of them because both import it and neither may import
the other — `content_prompts` builds a `Contract` from a thread, `content_resolver`
turns one into media. Everything here is data and vocabulary; nothing here does
I/O, calls a model, or knows what a vault is.

🚨 A refusal is a STATE, never silence. The caller turns it into a truthful
message, a fallback, or an operator escalation — but it always knows why.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field

# ── Typed refusals ──────────────────────────────────────────────────
NO_ASK = "no_ask"                        # nothing was asked for in the thread
UNSUPPORTED_SUBJECT = "unsupported_subject"   # asked for something nobody curated
EMPTY_SHELF = "empty_shelf"              # the curated shelf exists but is empty
EXHAUSTED_FOR_FAN = "exhausted_for_fan"  # he already owns/has seen all of it
# 🚨 The two refusals that used to hide inside EXHAUSTED_FOR_FAN, which claims he
# has seen everything. Both are SHELF facts, not fan facts, and an operator can
# only act on them once they are named: `no_media_of_kind` means describe (or
# shoot) some videos, `no_solo_media` means every match has company in frame.
NO_MEDIA_OF_KIND = "no_media_of_kind"    # he named photo/video; none of that kind fits
NO_SOLO_MEDIA = "no_solo_media"          # all that fits has company in frame / is unsendable
INSUFFICIENT_QUANTITY = "insufficient_quantity"  # fewer than asked for
NO_MATCH = "no_match"                    # the matcher found nothing that fits
CUSTOM_REQUEST = "custom_request"        # he wants something that would be FILMED
VERIFY_REJECTED = "verify_rejected"      # every pick failed the adversarial check
LLM_UNAVAILABLE = "llm_unavailable"      # cap hit / provider error

# The kinds a fan can NAME in an ask, and the kinds the pool can be filtered to.
# `audio` is here so "send me a voice note" is answered honestly: every audio row
# on this roster is an OF placeholder with no prose, so the pool comes back empty
# and the refusal is NO_MEDIA_OF_KIND — which tells an operator to describe that
# shelf, instead of the ask quietly resolving to stills.
MEDIA_KINDS = ("photo", "video", "audio")

# Words that would match half the vault and tell the matcher nothing.
_STOPWORDS = frozenset({
    "the", "and", "for", "you", "your", "with", "some", "that", "this", "have",
    "want", "wanna", "send", "show", "see", "pic", "pics", "photo", "photos",
    "video", "videos", "vid", "vids", "please", "more", "one", "get", "got",
    "can", "could", "would", "like", "love", "really", "just", "them", "they",
    "her", "his", "him", "she", "from", "out", "off", "any", "all", "new",
})

# 🚨 Words that name no content. A subject made only of these is "send me
# something", so there is nothing she can be missing: "not exactly preview but…"
# went to a man who asked for another preview. The ONE list, for the caption's
# noun and for the hedge.
_GENERIC_WORDS = _STOPWORDS | frozenset({
    "a", "an", "of", "to", "in", "on", "it", "its", "is", "i", "im", "id", "me",
    "my", "u", "ur", "us", "be", "do", "if", "so", "or", "what", "whatever",
    "those", "these", "there", "here", "thing", "things", "something",
    "anything", "everything", "some", "sum", "surprise", "surprises", "preview",
    "previews", "teaser", "teasers", "post", "posts", "sale", "sales", "deal",
    "bundle", "bundles", "pack", "packs", "set", "sets", "content", "stuff",
    "media", "ppv", "ppvs", "message", "messages", "another", "other", "others",
    "else", "extra", "next", "latest", "exclusive", "special", "solo", "clip",
    "clips", "picture", "pictures", "image", "images", "good", "nice", "hot",
    "sexy", "spicy", "naughty", "today", "tonight", "now", "again",
    "otro", "otra", "mas", "más", "algo", "foto", "fotos", "fotito", "fotitos",
})
# A reply made only of these (and the above) takes HER offer. It asks for nothing.
_ACCEPT_WORDS = frozenset({
    "yes", "yas", "yass", "yea", "yeah", "yeas", "yep", "yup", "ya", "yh", "ye",
    "ok", "okay", "okey", "k", "sure", "definitely", "absolutely", "fine", "deal",
    "course", "ofc", "si", "sí",
})
_POLITE_WORDS = frozenset({
    "pls", "plz", "please", "gimme", "give", "babe", "baby", "babes", "bby",
    "hun", "honey", "love", "sweetie", "cutie", "sexy", "mommy", "daddy", "papi",
    "amor", "lol", "haha", "hehe", "omg", "oh", "mm", "mmm", "hmm", "thanks",
    "thank", "go", "ahead", "then", "very", "much", "too", "let", "lets", "need",
    "take", "ill", "will", "am", "are", "hell", "fuck", "at", "by", "ready",
})
# Glue. Kept out of the lists above: "tell me" and "keep going" are his own asks.
_TALK_WORDS = frozenset({
    "about", "actually", "ask", "asked", "back", "because", "been", "before", "but",
    "cant", "come", "cuz", "day", "days", "did", "didnt", "does", "doing", "dont",
    "enough", "even", "ever", "every", "everyday", "feel", "find", "first", "forgive",
    "girl", "going", "gonna", "gotta", "guess", "had", "has", "havent", "hello", "hey",
    "hope", "how", "into", "ive", "keep", "know", "last", "later", "little",
    "lil", "long", "look", "looking", "looks", "lot", "make", "making", "man", "maybe",
    "mind", "mine", "miss", "must", "name", "never", "not", "only",
    "over", "own", "part", "pay", "right", "said", "say", "saying", "second", "seen",
    "sent", "should", "since", "sorry", "spend", "still", "talk", "tell", "than",
    "thats", "their", "think", "thinking", "thought", "time", "told", "try", "turn",
    "until", "used", "wait", "waiting", "was", "watch", "way", "well", "were", "when",
    "where", "which", "while", "who", "why", "wish", "without", "wont", "work",
    "yesterday", "youre", "yours",
    "con", "de", "el", "en", "eres", "es", "esta", "estas", "hacer", "la", "las", "los",
    "me", "mi", "muy", "para", "pero", "por", "puedes", "puedo", "que", "quiero", "si",
    "te", "tengo", "ti", "tiene", "tienes", "tu", "un", "una", "ver", "yo",
})
_WORD = re.compile(r"[^\W_]+")


def _words(text: str | None) -> list[str]:
    return _WORD.findall(re.sub(r"['’`]", "", str(text or "").casefold()))


def is_generic_subject(subject: str | None) -> bool:
    """Does this subject name no content at all? True for an empty one."""
    return all(w in _GENERIC_WORDS for w in _words(subject))


_FILLER_WORDS = _GENERIC_WORDS | _ACCEPT_WORDS | _POLITE_WORDS
_RUN = re.compile(r"(.)\1+")


def _spoken(word: str) -> str:
    """"mmmm" and "yesss" as the word lists spell them."""
    return next((w for w in (word, _RUN.sub(r"\1\1", word), _RUN.sub(r"\1", word))
                 if w in _FILLER_WORDS), word)


def content_words(text: str | None) -> set[str]:
    """The words of `text` that name something, for "does this line name it?"."""
    return {re.sub(r"(?<=[^\W\ds]{2})s$", "", w) for w in map(_spoken, _words(text))
            if len(w) > 1 and w not in _FILLER_WORDS | _TALK_WORDS}


def is_own_ask(quote: str | None, lines: list[str]) -> bool:
    """Is `quote` the fan's own request, or her offer coming back?

    `lines` are the thread's "FAN: …" / "HER: …" rows. The quote has to be in his
    rows word for word: the reader has quoted HER upsell line as his ask. And it
    has to add something to a yes: "yas", "send it", and "yes the hisoka one"
    after she offered the hisoka one are all her idea.
    """
    # The reader joins two of his messages with dots when the ask spans them.
    parts = re.split(r"\.{2,}|…", str(quote or ""))
    if len(parts) > 1 and any(is_own_ask(p, lines) for p in parts):
        return True
    his: list[str] = []
    hers: set[str] = set()
    for line in lines:
        who, _, body = line.partition(":")
        if who.startswith("FAN"):
            his += _words(body)
        else:
            hers.update(_words(body))
    q = _words(quote)
    # The reader clips at 120 characters, so a long quote can end mid-word.
    if len(str(quote or "")) >= 120:
        q = q[:-1]
    if not q or f" {' '.join(q)} " not in f" {' '.join(his)} ":
        return False
    rest = [w for w in q if _spoken(w) not in _FILLER_WORDS]
    if not _ACCEPT_WORDS.isdisjoint(map(_spoken, q)):
        rest = [w for w in rest if w not in hers]
    return bool(rest)


@dataclass(frozen=True)
class Contract:
    """What THIS transaction promised, read from the thread.

    `strict` is the difference between "he likes feet" and "only feet, right?".
    A strict contract may never be satisfied by a substitute — the caller must
    refuse rather than send something adjacent.
    """
    # 🚨 ASK and SUBJECT are two different facts, and conflating them was a bug.
    # "come show me" and "Show me" ARE asks for content (operator, 2026-08-11)
    # with no subject in them at all; "I wanna see them go home to their
    # families" carries the words "wanna see" and is not an ask for anything.
    # So the trigger is `is_ask`, and the subject may legitimately be null.
    is_ask: bool = False
    # He is describing a shoot that would have to be MADE — a scene, a prop, a
    # setup. Operator ruling 2026-08-11: the answer is "i don't have anything
    # like that, but check this kind of video", never a wrong send and never
    # silence. So it is an ask that refuses WITH an alternative.
    custom_request: bool = False
    subject: str | None = None          # the noun as he said it ("feet")
    category: str | None = None         # a curated category, when the subject maps
    rung: str | None = None             # a rung inside it, when he was specific
    media_kind: str | None = None       # one of MEDIA_KINDS, or None (no preference)
    # 🚨 He NAMED someone else — "you and your friend", "a threesome", "with a
    # guy". Default False, and False means SOLO ONLY: operator ruling
    # 2026-08-11, "if not asked fill only with images where only she is on if
    # not specified, that is important very." Company is opt-in, never a bonus.
    company: bool = False
    strict: bool = False
    quote: str = ""                     # his own words, for the audit trail
    # He asked for this himself. False when the bot opened the sale or he only
    # said yes to her offer, and then no caption may tell him what she does NOT
    # have: he never asked for it.
    own_ask: bool = True
    exclusions: list[str] = field(default_factory=list)
    # Query terms for RETRIEVAL — his own words plus the LLM's expansion of them.
    # A fan says "feet"; the vault descriptions say "soles", "toes", "barefoot",
    # "arches". A lexical scan on his word alone finds a fraction of the shelf,
    # and the model is far better at producing the vocabulary than a regex is.
    terms: list[str] = field(default_factory=list)
    # (floor, cap) explicitness tier HE set — see `tier_bounds`. Only the contract
    # read fills it.
    tiers: tuple[str | None, str | None] = (None, None)

    # The same subject without its step level, tried when `subject` finds no pack.
    plain: str | None = None
    # What he paid for the step before this one: the next one costs more.
    paid_step_cents: int = 0
    # The exclusions are themes he skipped, not words he said: a bundle may still fill.
    skipped_only: bool = False

    @property
    def asked(self) -> bool:
        return bool(self.is_ask or self.subject or self.category)


@dataclass(frozen=True)
class Resolution:
    media_ids: list[int]
    contract: Contract
    refusal: str | None = None
    considered: int = 0                 # candidates the matcher saw
    rejected_by_verify: int = 0
    # What she CAN send when the answer to his ask is no. A refusal that offers
    # nothing is silence, and silence is the failure shape this map keeps hitting.
    alternatives: list[int] = field(default_factory=list)
    rejected_ids: tuple[int, ...] = ()

    @property
    def ok(self) -> bool:
        return self.refusal is None and bool(self.media_ids)


_DRESSED = re.compile(r"non[- ]?nud|non[- ]?explicit|not (?:nude|naked|explicit)"
                      r"|no nud|\bsfw\b|\bcloth(?:ed|es|ing)\b|\bdressed\b", re.I)
_OUTFIT = re.compile(r"\boutfits?\b", re.I)
_NO_CLOTHES = re.compile(
    r"\b(?:no|without|out of|(?<!show )(?<!showing )off|remov\w+|los(?:e|ing))\b.{0,12}"
    r"\b(?:cloth|outfit)"
    r"|\b(?:cloth\w*|outfit)(?:\W+(?!on\b|not\b)\w+){0,3}\W+(?:off|removed)\b"
    r"|\bundress|\bstrip(?:s|ped|ping|tease)?\b", re.I)
_STAYS_ON = re.compile(r"\b(?:don'?t|do not|not|never|no|without) (?:\w+ )?"
                       r"(?:tak(?:e|ing)|remov(?:e|ing)|strip|undress)", re.I)
_NUDE = re.compile(r"\b(?:nud(?:e|es|ity)|naked|topless|nsfw|explicit|sexual)\b", re.I)
_HARD = re.compile(r"\b(?:hardcore|porn|penetration|sex)\b", re.I)
# "no censored nudes" is a man who wants them bare.
_HIDDEN = re.compile(r"censor|blur|implied|partial|semi|fake", re.I)


def tier_bounds(subject: str | None, exclusions: list[str],
                strict: bool) -> tuple[str | None, str | None]:
    """The explicitness HE set, as `(floor, cap)` tier names.

    Read off his exclusions and subject only. His quote is not evidence: "there was
    no nudity" is usually a complaint, the opposite wish.
    """
    subject = subject or ""
    stays_on = bool(_STAYS_ON.search(subject))
    no_clothes = bool(_NO_CLOTHES.search(subject)) and not stays_on
    bare = bool(_NUDE.search(subject))
    dressed = stays_on or not no_clothes and bool(
        _DRESSED.search(subject)
        or _OUTFIT.search(subject) and not (bare or _HARD.search(subject)))
    floor = cap = None
    for x in exclusions:
        x = re.sub(r"^\s*(?:no|not)\s+", "", x, flags=re.I)
        if _NO_CLOTHES.search(x):
            cap = "suggestive"
        elif _DRESSED.search(x):
            floor = "explicit"
        elif _HIDDEN.search(x):
            continue
        elif _NUDE.search(x):
            cap = "suggestive"
        elif _HARD.search(x):
            cap = cap or "explicit"
    if dressed:
        cap = "suggestive"
    elif strict and (no_clothes or bare):
        floor = "explicit"
    # Contradictory reads fail towards the milder set.
    return (None if cap == "suggestive" else floor), cap


def _empty(contract: Contract, refusal: str, **kw) -> Resolution:
    return Resolution(media_ids=[], contract=contract, refusal=refusal, **kw)


COUNT_MAX = 5

_NUMBER_WORDS = {
    "a": 1, "an": 1, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
    "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10, "eleven": 11,
    "twelve": 12,
}
_NOT_A_COUNT = frozenset({
    "sec", "secs", "second", "seconds", "min", "mins", "minute", "minutes",
    "hour", "hours", "few", "couple", "lot", "lots", "bunch", "ton", "tons",
    "handful", "pair",
})
_PRICE_AGE = frozenset({
    "dollar", "dollars", "buck", "bucks", "usd", "euro", "euros",
    "cent", "cents", "year", "years", "yr", "yrs", "yo", "old",
})
_GAP_STOP = _PRICE_AGE | frozenset({
    "and", "or", "but", "so", "then", "i", "im", "me", "my", "you", "u",
    "ur", "your", "is", "am", "are", "was", "want", "wanna", "need",
    "send", "get", "buy", "have", "got", "give", "for", "to", "of",
    "the", "with", "in", "on", "at", "from", "if",
})
_BUNDLE_WORDS = frozenset({"bundle", "pack", "set"})
_KIND_NOUNS = frozenset({
    "video", "videos", "vid", "vids", "clip", "clips",
    "pic", "pics", "picture", "pictures", "photo", "photos", "image", "images",
})
_COUNT_TOKEN = re.compile(r"[$€£]?\d+(?:[.,]\d+)?[$€£]?|[a-z]+")


def _count_word(tok: str) -> int | None:
    if tok.isdigit():
        return int(tok)
    if tok in ("a", "an"):
        return None
    return _NUMBER_WORDS.get(tok)


def asked_count(text: str | None) -> int | None:
    """Extract an explicit requested media count (2..COUNT_MAX) from a fan's ask."""
    toks = _COUNT_TOKEN.findall(str(text or "").lower())
    found: list[int] = []
    for i, tok in enumerate(toks):
        n = _count_word(tok)
        if n is None:
            continue
        if i >= 2 and toks[i - 1] == "of" and toks[i - 2] in _BUNDLE_WORDS:
            nxt = toks[i + 1] if i + 1 < len(toks) else ""
            if nxt not in _NOT_A_COUNT and nxt not in _PRICE_AGE:
                found.append(n)
                continue
        for gap in range(3):
            j = i + 1 + gap
            if j >= len(toks):
                break
            w = toks[j]
            if w in _KIND_NOUNS:
                found.append(n)
                break
            if not w.isalpha() or w in _NOT_A_COUNT or w in _GAP_STOP or w in _NUMBER_WORDS:
                break
    top = max(found, default=0)
    return min(COUNT_MAX, top) if top > 1 else None
