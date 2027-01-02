"""service/automations/pack_claim.py — the sentence he reads before he pays.

Split out of `pack_sender` on 2026-08-11. This module owns every word the fan
sees on a priced send and nothing else: no DB, no price, no wire. It is the
contract in the legal sense, and it is the artifact the whole pack lane exists
to keep honest.

## Why this is its own module

On 2026-07-31 two fans made their first-ever purchase and deleted their entire
OnlyFans accounts within hours. One asked three times *"only feet right?"*, paid
$3.25, received a bra/face selfie with no feet, and wrote *"Goodbye, you stupid
liar."* Every rule here is that message, turned into a predicate.

## The claim carries its own count

🚨 A clause is never a bare string. `Claim` pairs the text with the number it
promises, because the audit used to recover that number by summing every digit
in the rendered prose — so a fan whose own words carried a digit ("34DD tits",
"2 girls", "your top 3 sets") produced `counted=41` against 7 attached items and
was silently refused. Parsing your own output is not a check; it is a second
implementation of the thing you are checking, and it was the buggier one.

Both builders derive the count from the media list itself, so a caption cannot
disagree with what is attached even before the audit compares them.
"""
from __future__ import annotations

import re
import zlib
from dataclasses import dataclass

from vision import declines

from .content_contract import is_generic_subject

# 🚨 Fan-facing rung phrases. Internal folder names are TRIAGE vocabulary and are
# wrong for a fan: `nude` reads as HER BODY, which is rung 3. The negative half
# is load-bearing — "bare feet" alone leaves him free to expect rung 3 at $59.
RUNG_PHRASES: dict[tuple[str, str], str] = {
    ("feet", "tease"): "feet, covered",
    ("feet", "nude"): "bare feet, no nudity",
    ("feet", "nude-body"): "bare feet, and me nude with them",
}

# The corpus word, per (category, rung-agnostic). Real asks are short and
# literal — median 35 characters — so the noun is his, not ours.
ASK_NOUN: dict[str, str] = {"feet": "feet pics"}

# A voice line may not carry a number, a price, or a content claim: the clause
# above it is the contract, and a second claim underneath can contradict it.
_VOICE_BAN = re.compile(r"[0-9$€£]|\bpics?\b|\bphotos?\b|\bvideos?\b|\bset\b", re.I)


# Tags, JSON and entities: model output that is not a text she typed.
MARKUP = re.compile(r"<\s*/?\s*[a-z!]|[{}\[\]]|&#?\w+;", re.I)


def plain_line(text) -> str:
    """Model output as one line she could have typed, or "" when it is not one: not a
    string, markup, a refusal, or a false tease."""
    if not isinstance(text, str):
        return ""
    line = " ".join(text.split())
    return "" if MARKUP.search(line) or declines(line) or false_tease(line) else line


def _voice(text) -> str:
    """Her line under a claim: a plain line that states no second claim, or ""."""
    line = plain_line(text)
    return "" if _VOICE_BAN.search(line) else line


# Owner, 2026-12-27: "part 2 is coming" and "just unlocked this for u" never go out.
# The first sells a set that may not exist, the second says a priced one is his already.
# "u just unlocked it" is him, and true; so is "i unlocked my phone for u". A bubble
# this matches is dropped, so an arm needs the set in it, or nothing at all between
# the word and him.
_THING = r"(?:door|phone|car|gate|house|laptop|room|bike)s?\b"
_NOUN = r"(?:one|sets?|vids?|videos?|pics?|photos?|clips?|stuff|content)\b"
_SET = (r"(?:(?:this|it|that|these|those|them|something)\b(?!\s+(?:[\w']+\s+)?" + _THING + r")"
        r"|(?:(?!" + _THING + r")[\w']+\s+){0,3}?(?:(?:surprise|something)\b|" + _NOUN + r"))")
_FOR_U = r"(?:for|4)\s+(?:u|you|ya)\b"
_SOON = r"(?:soon|tonight|tomorrow|tmrw|later|next)\b"
_ADV = r"(?:(?:just|already|finally|even|have|had|really|actually|only|literally|legit|def)\s+)*"
# Whoever unlocked it when it was not her. Captured, because a match with it is no tease.
_HIM = (r"(?:\b(?P<him%d>u|you|ya|who|some(?:one|body)|" + _THING + r"(?:'?s)?(?:\s+is)?)"
        r"(?:'?ve)?\s+)?")
_FALSE_TEASE = re.compile(
    r"\b(?P<sequel>(?:part|pt\.?|episode)\s*#?\s*(?:[2-9]|two|three|ii+)|2nd part)\b"
    r"|\b(?:more|another (?:one|set)|(?:next|second) (?:one|part|set)"
    r"|the rest(?: of (?:it|them))?)(?:'?s)?\s+(?:(?:is|are|def|already)\s+)*"
    r"(?:coming|on (?:the|its) way)\b(?!\s+(?:over|home|back)\b)"
    r"|\bsend(?:ing)?\s+(?:(?:u|you)\s+)?the rest\s+" + _SOON +
    r"|\b(?:(?P<something>something)|surprise|sets?|vids?|pics?)\s+(?:[\w']+\s+){0,2}?coming\s+(?P<up>up\s+)?"
    + _SOON +
    r"|\b(?P<its>it'?s|consider it)\s+(?:(?:all|already|def|finally)\s+)*unlocked\b(?!(?:\s+(?:yet|now))?\s*\?)"
    r"|" + _HIM % 1 + _ADV + r"\bunlock(?:ed|ing)\s+(?:" + _SET + r"\s+(?:[\w']+\s+){0,3}?"
    r"|(?:(?:just|now|already|here)\s+)?)" + _FOR_U +
    r"|" + _HIM % 2 + r"(?:\bi(?:'?ve)?\s+" + _ADV + r"unlocked"
    r"|\b" + _ADV + r"just\s+unlocked(?!\s+" + _SET + r"\s*\?))\s+" + _SET +
    r"|\b(?:i'?ll|i will|i can|gonna|imma|let me|lemme|me to)\s+(?:just\s+)?unlock\s+"
    r"(?:" + _SET + r"\s+(?:[\w']+\s+){0,3}?)?" + _FOR_U, re.I)

_UNLOCKED = re.compile(r"\bunlock(?:ed|ing)\b", re.I)
_UNLOCK_WORD = re.compile(r"\bunlock", re.I)
_NOT_YET = re.compile(r"\b(?:once|when|after|until|till|if)\s+(?:(?:it|this|that)(?:['\u2019]s|\s+is)?\s+)?"
                      r"(?:(?:already|finally|fully)\s+)?$", re.I)
_ASKS_HIM = re.compile(r"\bunlock(?:ed|ing)\b(?:\s+" + _SET + r")?"
                       r"(?:\s+yet\b|(?:\s+(?:already|now|tonight|today|soon|later))?\s*\?)", re.I)
_FOR_U_THEN = re.compile(r"\b" + _FOR_U + r"\s+" + _ADV + r"unlock(?:ed|ing)(?:\s+" + _SET + r"|$)",
                         re.I)


# Every reply on the account passes through here, so ordinary chat that only shares
# the words must keep its bubble: a sequel with a screen named in its clause ("did u
# like the dune part 2 movie"), her own plans ("got something coming up tomorrow"), a
# door that is unlocked. "part 2 of my set" is hers, whatever is around it.
# Driver, 2026-12-28: no title guessing. A lost bubble is cheap, a tease is not, so a
# sequel with no screen word, or with "coming"/a time in it, goes. "show" is a screen
# only as a noun, and a clause with "my"/"our" in it is hers, whatever the screen.
_SCREEN = re.compile(r"^(?!.*\b(?:my|our)\b).*\b(?:movies?|films?|(?:the|that|this|a)\s+shows?"
                     r"|series|seasons?|episodes?|netflix|trailers?|cinema|anime)\b", re.I)
_LATER = re.compile(r"\b(?:coming|comin\b|upcoming|on (?:its|it's|the) way|otw\b|drops?\b"
                    r"|this weekend|" + _SOON + ")", re.I)
_OF_HERS = re.compile(r"\s+of\s+(?:my|the|this|that|these)\s+(?:[\w']+\s+){0,2}?" + _NOUN, re.I)
_CLAUSE = re.compile(r"[.?!,;\n\u2014\u2013]")
_HER_PLANS = re.compile(r"\b(?:got|have|has|had)\s+$", re.I)
_THING_BEFORE = re.compile(r"\b" + _THING, re.I)
_TO_HIM = re.compile(r"\b" + _FOR_U, re.I)


def _ordinary(m: re.Match, line: str) -> bool:
    clause = _CLAUSE.split(line[:m.start()])[-1]
    if _TO_HIM.search(line[m.end():]):
        return False
    if m["sequel"]:
        after = _CLAUSE.split(line[m.end():])[0]
        said = f"{clause} {after}"
        return (not _OF_HERS.match(after) and bool(_SCREEN.search(said))
                and not _LATER.search(said))
    if m["up"]:
        return bool(m["something"]) and bool(_HER_PLANS.search(clause))
    if m["its"]:
        return bool(_THING_BEFORE.search(clause))
    return False


def false_tease(line: str | None) -> bool:
    line = line if isinstance(line, str) else ""
    return any(not (m["him1"] or m["him2"] or _ordinary(m, line))
               for m in _FALSE_TEASE.finditer(line))


def claims_unlocked(line: str) -> bool:
    """She says that she unlocked it for him. A promise of a next set or "once it's unlocked" is no such claim."""
    return any((u := _UNLOCK_WORD.search(m[0])) and not (m["him1"] or m["him2"] or _ordinary(m, line))
               and not _NOT_YET.search(line[:m.start() + u.start()])
               for m in _FALSE_TEASE.finditer(line))


def drop_false_teases(text: str | None) -> str:
    """Her reply without the bubbles that promise a next set or call a paid one his."""
    said = str(text or "").strip()
    lines = [x for x in said.split("\n") if x.strip()]
    kept = [x for x in lines if not false_tease(x)]
    kept = [x for i, x in enumerate(kept)
            if not _split_unlock(x, kept[i - 1] if i else "", "".join(kept[i + 1:i + 2]))]
    return said if len(kept) == len(lines) else "\n".join(kept)


def _split_unlock(line: str, before: str, after: str) -> bool:
    """"something just for u" / "unlocked it" is the same phrase cut in two bubbles.
    A question is about whether HE unlocked it."""
    if not _UNLOCKED.search(line) or _ASKS_HIM.search(line):
        return False
    return (false_tease(_words(f"{line} {after}"))
            or bool(_FOR_U_THEN.search(_words(f"{before} {line}"))))


def _words(text: str) -> str:
    return " ".join(re.findall(r"[\w']+", text))


_REPLY_MAX_CHARS = 600        # OF truncates the chat-list preview past this

# The kinds that are moving images. Defined HERE, in the dependency-free leaf,
# and imported by `pack_pricing` — a clip priced as video but captioned "pic" is
# the caption/payload disagreement this whole lane exists to prevent, and two
# copies of this tuple is how that happens.
MOVING_KINDS = ("video", "gif")

# Her VOICE. Named separately from stills because it is neither — see
# `_media_phrase`, where "not moving" used to mean "a picture".
AUDIO_KINDS = ("audio",)
# The authored noun's own media word, stripped when the phrase names the media
# itself: "feet pics" + a clip becomes "5 pics + 2 vids of bare feet".
_TRAILING_MEDIA_WORD = re.compile(r"\s*\b(pics?|photos?|videos?|vids?)\b\s*$")


@dataclass(frozen=True)
class Claim:
    """What the caption promises: the words, and the number of pieces.

    `n` is always derived from the media list the clause was built from — never
    passed in, never parsed back out.
    """
    text: str
    n: int


def _media_phrase(kinds: list[str]) -> tuple[str, int]:
    """`"6 pics + 1 vid"` and the count it claims.

    The ONE place a pack's media is counted and named. Both clause builders go
    through it, because two implementations of the contract line is exactly the
    drift that put a video inside a pack captioned "7 bare feet pics".

    🚨 AUDIO is its own word. It used to fall into the `pics` bucket by
    subtraction — anything not moving was a picture — so a voice note shipped as
    "3 pics". 699 audio rows on this roster are retrievable today, which makes
    that a caption that lies about what he is paying for, in the one line he
    reads before deciding. The same bug as the video-in-a-stills-pack above,
    caught before it reached a fan rather than after.
    """
    low = [str(k or "").lower() for k in kinds]
    vids = sum(1 for k in low if k in MOVING_KINDS)
    auds = sum(1 for k in low if k in AUDIO_KINDS)
    buckets = ((len(low) - vids - auds, "pic"), (vids, "vid"), (auds, "voice note"))
    parts = [f"{n} {word}{'s' * (n > 1)}" for n, word in buckets if n]
    # An empty pack is not a phrase, but it is not this function's error to
    # raise either — `audit_ask` rule 1 compares the count and refuses the send.
    return (" + ".join(parts) if parts else "0 pics"), len(low)


def render_clause(category: str, rung: str, kinds: list[str]) -> Claim:
    """The CURATED claim — an authored rung phrase, counted from the media.

    Grammar is `"{n} {rung-qualified ask noun}"`, the rung folded INTO the noun
    rather than trailing in a dash-clause, because OF truncates a long caption in
    the chat-list preview: a voice-first caption shows him the flirt and hides
    the subject at exactly the moment he decides whether to open it.

    🚨 The `kinds` list is REQUIRED. This once said "pics" about packs containing
    VIDEO — caught 2026-08-11 in a live dry-run, where a 7-item feet pack held 5
    photos and a 4-second clip and was captioned "7 bare feet pics". `ASK_NOUN`
    hardcodes the media word per category; the shelves were stills when it was
    written and the whole-vault work put clips on them. No audit rule caught it,
    because `audit_pack`'s rules 1-5 check MEMBERSHIP and never the noun.

    It used to take `n` and an OPTIONAL `kinds`, which let a caller state a count
    the media did not support. Deriving both from one list removes the
    disagreement rather than checking for it.
    """
    body, n = _media_phrase(kinds)
    noun = ASK_NOUN.get(category, f"{category} pics")
    if any(str(k or "").lower() in MOVING_KINDS for k in kinds):
        subject = _TRAILING_MEDIA_WORD.sub("", noun).strip()
        if not subject:
            return Claim(body, n)
        return Claim(f"{body} of {'bare ' if rung == 'nude' else ''}{subject}", n)
    # All stills: keep the authored wording, which reads better than the generic
    # "7 pics of bare feet" and is what the shelves have shipped since 08-01.
    if rung == "nude":
        return Claim(f"{n} bare {noun}", n)
    phrase = RUNG_PHRASES.get((category, rung))
    if phrase:
        return Claim(f"{n} {noun} — {phrase}", n)
    return Claim(f"{n} {noun}", n)


_NOUN_MAX_CHARS = 60
# "7 vids of leggings" reads like a shop: what is worn is worn by her.
_WORN = re.compile(
    r"(?:(?!me\b|my\b|in\b)[a-z]+ ){0,2}(?:leggings|lingerie|bikinis?|panties|thongs?|stockings"
    r"|heels|jeans|skirts?|dress(?:es)?|bras?|lace|swimsuits?|pantyhose|fishnets|tights"
    r"|yoga pants|shorts|socks|uniforms?)(?: (?:on|in|at) .+)?", re.I)


def _his_noun(subject: str | None) -> str:
    """His word for what he asked for, or "" when he named no content.

    "3 vids of videos" — his subject IS the media word. Live dry-run against a
    fan whose whole ask is the format ("do you have vids for purchase").
    Naming it twice reads as broken, and the count already says it. "1 pic of
    another preview" is the same hole with a different word in it.
    """
    noun = " ".join(str(subject or "").split())
    if len(noun) > _NOUN_MAX_CHARS:
        noun = noun[:_NOUN_MAX_CHARS + 1].rsplit(" ", 1)[0]
    return "" if is_generic_subject(noun) or declines(noun) else noun


def needs_action(subject: str | None, substitute: bool) -> bool:
    """Does this caption need the describe-derived "what she is doing in it"?

    The rule lives HERE because it is a fact about the words, not about the
    planner: a caption needs the phrase exactly when it would otherwise say
    nothing about the media.

      • a SUBSTITUTE always needs it — its whole subject clause is a hedge;
      • a FIT needs it only when his ask named no noun. "7 pics of ass" already
        says what it is, and paying a model to re-say it is how a caption that
        has shipped for weeks starts drifting.

    🚨 It gates an LLM CALL, so a False here is money as well as words.
    """
    return bool(substitute or not _his_noun(subject))


def ask_clause(kinds: list[str], subject: str | None,
               action: str = "") -> Claim:
    """The VAULT-WIDE claim: a count, the media word, and his own noun.

    It has to name the MEDIA. "6 booty" is not English and, worse, is not a
    promise he can hold her to — and OF truncates a long caption in the
    chat-list preview, so this is often the only thing he reads before deciding
    whether to unlock.

    No subject is a legitimate answer here ("show me" names nothing), and the
    clause used to simply drop the noun — which is how a $87 send went out
    captioned "3 vids" and nothing else (blake, 2026-08-16; he bought it
    anyway). Operator ruling that day: when his ask named nothing, SAY WHAT IS
    IN IT, shortly. `action` is that phrase, from the vault's own describe pass
    via `content_resolver.action_phrase`, and it is used ONLY in the no-noun
    case — a caption that already names his subject is left byte-identical.
    """
    body, n = _media_phrase(kinds)
    noun = _his_noun(subject)
    if noun:
        her = ("me " if re.match(r"(?:wearing|in)\s", noun, re.I)
               else "me in " if _WORN.fullmatch(noun) else "")
        return Claim(f"{body} of {her}{noun}", n)
    act = clean_action(action)
    return Claim(f"{body}, {act}" if act else body, n)


# Owner ruling 2026-12-26: one fixed opener on every substitute read as a bot,
# and echoing his words back read worse. The opener still says up front that
# this is not the thing he asked for (the 2026-08-16 honesty ruling stands), and
# `is_substitute_claim` keys on this set — plus the legacy "not exactly", so old
# messages and in-flight plans still pass the audit.
#
# `{a}` is where the address goes, " babe" or nothing. The code fills it; no
# opener carries a pet name of its own.
_SUBSTITUTE_LEADS = (
    "dont have that one{a} but heres",
    "wish i had that for u{a} but heres",
    "hmm{a} closest i got is",
    "havent made that yet{a} lol but heres",
    "ok{a} dont be mad i dont have that, heres",
    "cant do that one rn{a} but u get",
    "thats not one i have{a} so heres",
    "ooh{a} i dont have that.. but i do have",
    "not that one{a} sorry lol but heres",
    "mm{a} i dont have that yet but look,",
    "closest thing i have for u{a} is",
    "no luck with that one{a} but heres",
)
_SUBSTITUTE_LEAD_RE = re.compile(
    r"\s*(?:" + "|".join(re.escape(lead).replace(r"\{a\}", r"(?: [^\W\d_]{2,20})?")
                         for lead in _SUBSTITUTE_LEADS) + r")(?!\w)|\s*not exactly\b", re.I)
FALLBACK_ACTION = "something i think ull like"

# The action phrase is written by a model and lands in the contract, so it is
# bounded like one. `_VOICE_BAN` is reused deliberately: a phrase carrying a
# digit, a price or a media word would state a second claim under the one the
# audit checks, which is the exact failure `compose_caption` already refuses a
# voice line for.
_ACTION_MAX_CHARS = 90


def clean_action(text: str | None) -> str:
    """A model's "what she is doing in it" phrase, made safe for the contract.

    Returns "" for anything it cannot vouch for — an empty action is a caption
    that reads exactly as it did before this existed, which is why every check
    here drops the phrase rather than repairing it. A repaired phrase is still a
    phrase nobody wrote.
    """
    line = " ".join(str(text or "").split()).strip().strip('"').strip()
    line = line.rstrip(".!").strip().lower()
    if not _voice(line):
        return ""
    if len(line) > _ACTION_MAX_CHARS:
        line = line[:_ACTION_MAX_CHARS].rsplit(" ", 1)[0].strip()
    return line if len(line) >= 3 else ""


def stand_in_theme(claim_text: str) -> str:
    """What an `ask_clause` with no noun says she is doing, without the count. "" when
    the caption only says there is something in it."""
    act = claim_text.partition(", ")[2]
    return "" if act == FALLBACK_ACTION else act


def substitute_clause(kinds: list[str], subject: str | None,
                      action: str = "", address: str = "") -> Claim:
    """The claim for media that is NOT what he asked for.

    🚨 The one clause that must never promise its subject. `ask_clause` renders
    "4 vids of joi", and `audit_ask` checks count, liveness and company — never
    whether the media matches the noun. So routing substitutes through the
    normal builder ships a lie that passes every existing gate, which is worse
    than the silence it replaces. So his noun never appears here at all: the
    opener ("wish i had that for u but heres …") is a hedge, "4 vids of joi" is
    a promise. `subject` is accepted for the callers and deliberately unused.

    `action` is what she is DOING in the media he is about to receive, derived
    from the vault's own descriptions (`content_resolver.action_phrase`) and
    sanitised by `clean_action`. It is the "but I have THIS" half — without it a
    substitute names only what it ISN'T, which is a refusal wearing a price. It
    is optional on purpose: a capped or erroring model must degrade to the
    fallback phrase, never to silence. The opener is picked from the phrase, so
    the same media always reads the same. `address` is one word, his name or a
    pet name, or "" for none.

    Same `_media_phrase` as every other clause, so a mixed send says "3 pics +
    1 vid" and the count the audit checks is the count he receives.
    """
    body, n = _media_phrase(kinds)
    act = clean_action(action) or FALLBACK_ACTION
    lead = _SUBSTITUTE_LEADS[zlib.crc32(act.encode()) % len(_SUBSTITUTE_LEADS)]
    lead = lead.format(a=f" {address}" if address else "")
    return Claim(f"{lead} {act}, {body}", n)


def is_substitute_claim(text: str) -> bool:
    """Did the substitute frame survive to the wire? `audit_ask`'s rule 4.

    Checked at the START of the string on purpose: `compose_caption` leads with
    the clause because OF truncates the chat-list preview, so a frame that has
    drifted into the tail is a frame he will not read before deciding.
    """
    return bool(_SUBSTITUTE_LEAD_RE.match(str(text or "")))


def product_description(category: str, rung: str) -> str:
    """The blurb stored on the rung's `CatalogItem`, for the model to quote.

    🚨 COUNT-FREE. It is stored once and serves fans receiving 3 to 12 items, so
    a stored "11 bare feet pics" is a lie to the fan who got 7 — and this is the
    text `_pending_block` answers "its feet right?" from. The number lives only
    in the rendered claim.
    """
    phrase = RUNG_PHRASES.get((category, rung), f"{category}, {rung}")
    return (f"{phrase}. Sold as a set of photos from her {category} collection; "
            f"the number of photos depends on the price.")


def voice_line_ok(text: str | None) -> bool:
    """Would `compose_caption` KEEP this line, or silently drop it?

    The drop is the right behaviour — a voice line carrying a digit or a media
    word states a second claim under the contract — but it is invisible to the
    caller, so a lane that generates its line has no way to know it shipped a
    bare clause instead. This is that question, asked in the one place the ban
    lives. A caller that gets False falls back to a line it authored itself.

    Deliberately NOT `clean_action`: that one is bounded for the CONTRACT (48
    chars, lowercased, repaired-or-dropped). A voice line is her reply to the
    thread and is bounded by `compose_caption`'s own remaining budget.
    """
    return bool(_voice(text))


def compose_caption(claim: Claim, voice_line: str | None) -> str:
    """Claim clause first, then her reply to the thread.

    ⚠️ The clause LEADS because OF truncates a long caption in the chat-list
    preview: a voice-first caption shows him the flirt and hides the subject at
    exactly the moment he decides whether to open it.

    The voice line is rejected — not trimmed — when it carries a digit, a
    currency symbol, a content-claim word or a refusal. The clause above it is the contract
    and a second claim underneath can only contradict it.
    """
    line = _voice(voice_line)
    if not line:
        return claim.text
    budget = _REPLY_MAX_CHARS - len(claim.text) - 2
    if budget <= 0:
        return claim.text
    return f"{claim.text}\n\n{line[:budget]}"
