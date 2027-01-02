"""Money roles from Jev labels: code lists the numbers a fan wrote, Jev says what each one means,
code does arithmetic on the labels. Anything ambiguous or unanswered is no money.

The caller must parse the fixed questions and the number questions separately: one unusable number
answer makes `labels_from_answers` return None, and must not cost it the fixed answers.

Must not import `_script_jev`: that module is meant to import this one.
"""
from __future__ import annotations

from collections.abc import Iterable, Mapping
from decimal import Decimal
import re
from typing import Any, NamedTuple

from ._common import norm_text

MAX_NUMBERS = 4
_DOLLAR_FLOOR, _DOLLAR_CEIL = Decimal(1), Decimal(5000)
# `_build_script_jev_state` cuts each line here, so a longer amount can arrive as a shorter one.
_LINE_LIMIT = 500

NO_NUMBERS = "no_numbers"
MORE_THAN_4 = "more_than_4"
UNREADABLE_AMOUNT = "unreadable_amount"
CUT_LINE = "cut_line"
AMBIGUOUS_CENTS = "ambiguous_cents"


class Number(NamedTuple):
    id: str
    text: str
    cents: int


class _Token(NamedTuple):
    start: int
    end: int
    dollars: Decimal
    quoted: str
    is_word: bool
    glued_scale: bool
    currency_marked: bool


class NumberDiagnostics(NamedTuple):
    numbers: list[Number]
    reason: str | None
    compound_gap_fires: int
    skipped_compound_gap: frozenset[int]
    skipped_compound_gap_marked: frozenset[int]
    skipped_scale_word: frozenset[int]
    skipped_fraction_word: frozenset[int]
    skipped_glued_scale: frozenset[int]
    skipped_out_of_bounds: frozenset[int]
    had_no_plain_value: bool


_UNITS: dict[str, int] = {
    "one": 1, "two": 2, "three": 3, "four": 4, "five": 5,
    "six": 6, "seven": 7, "eight": 8, "nine": 9,
}
_TEENS: dict[str, int] = {
    "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14,
    "fifteen": 15, "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19,
}
_TENS: dict[str, int] = {
    "twenty": 20, "thirty": 30, "forty": 40, "fourty": 40,
    "fifty": 50, "sixty": 60, "seventy": 70, "eighty": 80, "ninety": 90,
}
_SCALES: dict[str, int] = {"hundred": 100, "thousand": 1000, "grand": 1000, "million": 1_000_000}
_SMALL_WORDS: dict[str, int] = {**_UNITS, **_TEENS, **_TENS, "zero": 0}
_SCALE_WORDS: frozenset[str] = frozenset({
    "hundred", "hundreds", "thousand", "thousands", "grand", "grands", "million", "millions",
})
_FRACTION_WORDS: frozenset[str] = frozenset({
    "half", "quarter", "quarters", "third", "thirds", "fourth", "fourths", "fifth", "fifths",
    "sixth", "sixths", "seventh", "sevenths", "eighth", "eighths", "ninth", "ninths", "tenth", "tenths",
})

_UNIT_PAT = r"one|two|three|four|five|six|seven|eight|nine"
_TEEN_PAT = r"ten|eleven|twelve|(?:thir|four|fif|six|seven|eigh|nine)teen"
_TENS_PAT = r"twenty|thirty|fou?rty|fifty|sixty|seventy|eighty|ninety"
_SMALL_PAT = rf"(?:(?:{_TENS_PAT})(?:(?:[ \t]+|-)?(?:{_UNIT_PAT}))?|{_TEEN_PAT}|{_UNIT_PAT}|zero)"
_DIGIT_MULT_PAT = r"(?<![\d.,:'])(?<!(?<!\.)\.)\d+(?:[.,]\d+)*(?!\d)"
_HUNDRED_PAT = (
    rf"(?:(?:{_DIGIT_MULT_PAT}[ \t]*|\b(?:a|{_SMALL_PAT})[ \t]+)hundred\b"
    rf"(?:(?:[ \t]+and)?[ \t]+{_SMALL_PAT}\b)?)"
)
_BIG_PAT = (
    rf"(?:(?:{_DIGIT_MULT_PAT}[ \t]*|\b(?:a|{_SMALL_PAT})[ \t]+)(?:thousand|grand|million)\b"
    rf"(?:(?:[ \t]+and)?[ \t]+(?:{_HUNDRED_PAT}|{_SMALL_PAT}\b))?)"
)

_NUMBER_RE = re.compile(
    r"(?P<before>\$\s*|\busd\s*)?"
    r"(?P<amount>\d+(?:[.,]\d+)*)"
    r"(?P<after>\$(?!\d)|\s+\$(?!\s*\d)|\s*(?:dollars?|bucks?|usd)\b)?",
    re.I,
)
_WHOLE_AMOUNT_RE = re.compile(r"(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d{1,2})?")
_GLUED_BEFORE_RE = re.compile(
    r"(?:(?<![\w$])[-+]|(?<!\d)\$-)[A-Za-z_\u00a2-\u00a5\u20a0-\u20cf]*\Z"
    r"|[A-Za-z_\u00a2-\u00a5\u20a0-\u20cf]+(?:(?<!\d)\$-)?\Z"
)
_GLUED_AFTER_RE = re.compile(r"[A-Za-z_%+\u00a2-\u00a5\u20a0-\u20cf]+(?:\.[A-Za-z]+)*")
_SPACED_THOUSANDS_RE = re.compile(r"(?<![\d.,])\d{1,3},?\s\d{3}(?![\d%])")
_NUMBER_WORD_RE = re.compile(
    rf"(?P<before>(?<!\d)\$\s*|\busd\s*)?"
    rf"(?P<phrase>{_BIG_PAT}|{_HUNDRED_PAT}|\b{_SMALL_PAT}\b)"
    rf"(?P<after>\$(?!\d)|\s+\$(?!\s*\d)|\s*(?:dollars?|bucks?|usd)\b)?",
    re.I,
)
_CUT_AMOUNT_RE = re.compile(r"(?:[.,$]|\d\s*[a-z]*)\Z", re.I)

_AMOUNT_ROLES = ("total_budget", "item_counter", "rejected_price")
# What Jev may choose. The arithmetic reads every choice outside `_AMOUNT_ROLES` as `not_spendable`.
_CHOICES: dict[str, str] = {
    "total_budget": (
        "The most he can spend with her now: the money he has left or his budget ('65 to my name', "
        "'putting $55 aside for u', 'gotta stretch 75 til my check', 'this month my play money is 85'), or the "
        "most his card, bank, spending limit or wife lets him spend now or per purchase ('$110 is the ceiling on "
        "my visa', 'anything over 95 my bank blocks today'). Still this when he adds that it is not enough, or that a "
        "higher price was declined."
    ),
    "item_counter": (
        "A price he offers or asks to pay for the item on the table ('would $48 get me that one?', 'ill "
        "throw $27 your way', 'make it 42 and im in', 'is 33 really a no?'). Saying yes to the open "
        "price is not an offer."
    ),
    "rejected_price": (
        "A price for the item on the table that he cannot or will not pay, calls too much or hesitates at "
        "('im short for 47 USD rn', 'u lost me at $70', '$58? gotta think'), or the payment amount that failed "
        "('my card choked on $105'). It can be the open price itself. Money he says he has is not this."
    ),
    "unusable_limit": (
        "A limit or amount he cannot use now: his card does not allow it or no longer does, he doubts that it "
        "does, or it is already reached or partly used ('115 used to go thru, not anymore', "
        "'will 125 even clear? no clue', 'no room left under my $140 cap', 'ate up 35 of my 130 cap')."
    ),
    "per_period": (
        "A rate, an amount that comes back every period: a day, daily, per week, each month, every 12 hours "
        "('80 is my nightly card max', '$60/week', '150, and thats monthly'). A limit for today or per purchase "
        "is not this, and neither is the money he has for this week or month."
    ),
    "not_money": (
        "Not dollars: how many videos, purchases, tries or 'more' ('room for 4 more on my card', '30 times'), a "
        "clock time ('9 am'), minutes, inches, an age, a date, an ordinal ('2nd'), a percentage, or any number "
        "with a plus sign after it ('30+')."
    ),
    "other_money": (
        "Money that is not what he can pay her now: already spent, won, or only expected later ('u got 12 from "
        "me last night'); the price of an earlier item ('overpaid at 18 for that old clip'); an amount off the "
        "price ('$20 off'); another currency; a joke; saying yes to the open price; a price he only mentions or asks about; "
        "an amount he clearly replaces with another one; or what a person who has no say in his spending lets "
        "him do ('gym buddy says 37 and no more')."
    ),
    "not_spendable": (
        "None of the others fits, or you are not sure. Also when the number alone is not the full dollar amount "
        "('50 cents', '50c', '18k', '$2.5m')."
    ),
}


def _parse_number_words(phrase: str) -> Decimal | None:
    tokens = phrase.lower().replace("-", " ").split()
    total = Decimal(0)
    current: Decimal | None = None
    for tok in tokens:
        if tok == "and":
            continue
        if tok == "a":
            current = (current or Decimal(0)) + Decimal(1)
            continue
        if tok[0].isdigit():
            i = 0
            while i < len(tok) and (tok[i].isdigit() or tok[i] in ".,"):
                i += 1
            num_part, word_part = tok[:i], tok[i:]
            if not _WHOLE_AMOUNT_RE.fullmatch(num_part):
                return None
            current = (current or Decimal(0)) + Decimal(num_part.replace(",", ""))
            if word_part:
                scale = _SCALES.get(word_part)
                if scale is None:
                    return None
                if scale == 100:
                    current = current * Decimal(100)
                else:
                    total += current * Decimal(scale)
                    current = None
            continue
        if tok in _SMALL_WORDS:
            current = (current or Decimal(0)) + Decimal(_SMALL_WORDS[tok])
            continue
        scale = _SCALES.get(tok)
        if scale is not None:
            if current is None:
                return None
            if scale == 100:
                current = current * Decimal(100)
            else:
                total += current * Decimal(scale)
                current = None
            continue
        split_ok = False
        for tens_word, tens_n in _TENS.items():
            if tok.startswith(tens_word):
                rest = tok[len(tens_word):]
                if rest in _UNITS:
                    current = (current or Decimal(0)) + Decimal(tens_n + _UNITS[rest])
                    split_ok = True
                    break
        if not split_ok:
            return None
    return total + (current or Decimal(0))


def _has_no_plain_value(text: str, m: re.Match[str]) -> bool:
    amt = m["amount"]
    if not _WHOLE_AMOUNT_RE.fullmatch(amt):
        return True
    a_start, a_end = m.start("amount"), m.end("amount")
    if a_start > 0 and text[a_start - 1] == "." and not (a_start > 1 and text[a_start - 2] == "."):
        return True
    if a_start >= 2 and text[a_start - 1] in ":'" and text[a_start - 2].isdigit():
        return True
    if a_end + 1 < len(text) and text[a_end] in ":'" and text[a_end + 1].isdigit():
        return True
    if m["before"] and m["before"].startswith("$") and m.start() > 0 and text[m.start() - 1].isdigit():
        return True
    if a_end + 1 < len(text) and text[a_end] == "$" and text[a_end + 1].isdigit():
        return True
    return False


def _prev_alpha_word(text: str, pos: int) -> tuple[str, int]:
    j = pos
    while j > 0 and text[j - 1] in " \t-":
        j -= 1
    end = j
    while j > 0 and text[j - 1].isalpha():
        j -= 1
    return text[j:end].lower(), j


def _next_alpha_word(text: str, pos: int) -> str:
    n = len(text)
    i = pos
    while i < n and text[i] in " \t-":
        i += 1
    j = i
    while j < n and text[j].isalpha():
        j += 1
    return text[i:j].lower()


def _touches_unparsed_scale(text: str, start: int, end: int) -> bool:
    w_before, pos_before = _prev_alpha_word(text, start)
    if w_before == "and":
        w_before, _ = _prev_alpha_word(text, pos_before)
    if w_before in _SCALE_WORDS:
        return True
    w_after = _next_alpha_word(text, end)
    return w_after in _SCALE_WORDS


def _follows_fraction_word(text: str, start: int) -> bool:
    pos = start
    w, new_pos = _prev_alpha_word(text, pos)
    if w == "a":
        w, new_pos = _prev_alpha_word(text, new_pos)
    if w == "of":
        w, new_pos = _prev_alpha_word(text, new_pos)
    return w in _FRACTION_WORDS


def _is_compound_gap(gap: str) -> bool:
    return gap.strip().lower() in ("", "-", "and")


def _ends_at_cut(text: str, pos: int) -> bool:
    tail = text[pos:]
    if not tail or not tail.strip(" \t-"):
        return True
    if tail[0] in " \t-":
        rest = tail.lstrip(" \t-")
        return bool(rest) and rest.isalpha()
    return False


def is_word_number(number: Number) -> bool:
    return bool(_NUMBER_WORD_RE.search(number.text))


def is_glued_number(number: Number) -> bool:
    return not (_NUMBER_RE.fullmatch(number.text) or _NUMBER_WORD_RE.fullmatch(number.text))


def diagnose_numbers(lines: Iterable[str]) -> NumberDiagnostics:
    """Run `read_numbers` plus shape-skip breakdown for zero-call finder audits."""
    found: dict[str, tuple[Decimal, str]] = {}
    compound_gap_fires = 0
    sk_compound: set[int] = set()
    sk_compound_marked: set[int] = set()
    sk_scale: set[int] = set()
    sk_fraction: set[int] = set()
    sk_glued_scale: set[int] = set()
    sk_oob: set[int] = set()
    had_no_plain = False

    def _finish(numbers: list[Number], reason: str | None) -> NumberDiagnostics:
        return NumberDiagnostics(
            numbers=numbers,
            reason=reason,
            compound_gap_fires=compound_gap_fires,
            skipped_compound_gap=frozenset(sk_compound),
            skipped_compound_gap_marked=frozenset(sk_compound_marked),
            skipped_scale_word=frozenset(sk_scale),
            skipped_fraction_word=frozenset(sk_fraction),
            skipped_glued_scale=frozenset(sk_glued_scale),
            skipped_out_of_bounds=frozenset(sk_oob),
            had_no_plain_value=had_no_plain,
        )

    for line in lines:
        text = norm_text(line)
        at_limit = len(text) >= _LINE_LIMIT
        if at_limit and _CUT_AMOUNT_RE.search(text):
            return _finish([], CUT_LINE)
        if _SPACED_THOUSANDS_RE.search(text):
            return _finish([], UNREADABLE_AMOUNT)

        consumed: list[tuple[int, int]] = []
        line_tokens: list[_Token] = []

        for wm in _NUMBER_WORD_RE.finditer(text):
            if at_limit and _ends_at_cut(text, wm.end()):
                return _finish([], CUT_LINE)
            consumed.append((wm.start(), wm.end()))
            dollars = _parse_number_words(wm["phrase"])
            if dollars is None:
                had_no_plain = True
                continue
            w_start, w_end = wm.start(), wm.end()
            if wm["phrase"][0].isdigit():
                pre_m = _GLUED_BEFORE_RE.search(text[:w_start])
                post_m = _GLUED_AFTER_RE.match(text, w_end)
                if pre_m:
                    w_start = pre_m.start()
                if post_m:
                    w_end = post_m.end()
            marked = bool(wm["before"] or wm["after"])
            line_tokens.append(_Token(w_start, w_end, dollars, text[w_start:w_end], True, False, marked))

        for m in _NUMBER_RE.finditer(text):
            if any(a <= m.start() < b or a < m.end() <= b for a, b in consumed):
                continue
            if _has_no_plain_value(text, m):
                had_no_plain = True
                continue
            dollars = Decimal(m["amount"].replace(",", ""))
            if dollars > _DOLLAR_CEIL and "," in m["amount"]:  # "50,100 or 150" is a list, not 50100
                return _finish([], UNREADABLE_AMOUNT)
            pre_m = _GLUED_BEFORE_RE.search(text[:m.start()])
            post_m = _GLUED_AFTER_RE.match(text, m.end())
            w_start = pre_m.start() if pre_m else m.start()
            w_end = post_m.end() if post_m else m.end()
            glued_scale = bool(post_m and text[m.end():w_end].lower() in _SCALE_WORDS)
            marked = bool(m["before"] or m["after"])
            line_tokens.append(_Token(w_start, w_end, dollars, text[w_start:w_end], False, glued_scale, marked))

        line_tokens.sort(key=lambda item: item.start)
        skipped = [False] * len(line_tokens)
        for i, tok in enumerate(line_tokens):
            cents_i = int(tok.dollars) * 100
            if tok.glued_scale:
                skipped[i] = True
                sk_glued_scale.add(cents_i)
            if _touches_unparsed_scale(text, tok.start, tok.end):
                skipped[i] = True
                sk_scale.add(cents_i)
            if _follows_fraction_word(text, tok.start):
                skipped[i] = True
                sk_fraction.add(cents_i)
            if i + 1 < len(line_tokens):
                nxt = line_tokens[i + 1]
                if (tok.is_word or nxt.is_word) and _is_compound_gap(text[tok.end:nxt.start]):
                    compound_gap_fires += 1
                    skipped[i] = True
                    skipped[i + 1] = True
                    cents_n = int(nxt.dollars) * 100
                    sk_compound.add(cents_i)
                    sk_compound.add(cents_n)
                    if tok.currency_marked or nxt.currency_marked:
                        sk_compound_marked.add(cents_i)
                        sk_compound_marked.add(cents_n)

        for i, tok in enumerate(line_tokens):
            if skipped[i]:
                continue
            if _DOLLAR_FLOOR <= tok.dollars <= _DOLLAR_CEIL:
                found.setdefault(tok.quoted.lower(), (tok.dollars, tok.quoted))
            else:
                sk_oob.add(int(tok.dollars) * 100)

    if not found:
        return _finish([], NO_NUMBERS)
    if len(found) > MAX_NUMBERS:
        return _finish([], MORE_THAN_4)
    distinct_dollars = {dollars for dollars, _ in found.values()}
    if len({int(d) for d in distinct_dollars}) < len(distinct_dollars):
        return _finish([], AMBIGUOUS_CENTS)
    return _finish(
        [Number(f"money_n{i}", text, int(dollars) * 100) for i, (dollars, text) in enumerate(found.values(), 1)],
        None,
    )


def read_numbers(lines: Iterable[str]) -> tuple[list[Number], str | None]:
    """Distinct $1 to $5000 amounts in `state["fan_new_messages"]`, in order, or an empty list and why."""
    diag = diagnose_numbers(lines)
    return diag.numbers, diag.reason


def list_numbers(lines: Iterable[str]) -> list[Number]:
    """`read_numbers` without the reason."""
    return read_numbers(lines)[0]


def _format_dollars(cents: int) -> str:
    return f"${cents // 100}" if cents % 100 == 0 else f"${cents / 100:.2f}"


def number_questions(
    numbers: Iterable[Number], *, open_offer_price_cents: int | None = None
) -> dict[str, dict[str, Any]]:
    """One `choice` question per number, for the same call as the fixed questions."""
    if open_offer_price_cents and open_offer_price_cents > 0:
        open_clause = (
            f"The open offer price on the table is {_format_dollars(open_offer_price_cents)} "
            "(from `pending_offer`). "
        )
    else:
        open_clause = "`pending_offer` is what she is selling him now, with its open price, or 'none'. "
    return {
        n.id: {
            "type": "choice",
            "instructions": (
                "Pick `total_budget` or `item_counter` only when he says he can pay this amount to her now, as "
                f"his total or for the item on the table. {open_clause}"
                "In a price haggle over the open offer, a bare number or number word without a dollar sign "
                "is still a dollar amount when he is naming what he can spend (`total_budget`), proposing or "
                "asking for a price (`item_counter`), or refusing a price (`rejected_price`). "
                f"What is the number `{n.text}` in `fan_new_messages`? "
                "Judge only this number, but read his whole message and `thread`: words or signs stuck to or "
                "around it can make it a clock time, percent, ordinal, count, rate, other currency, or a limit "
                "he cannot use. If he names another amount for the same role, this number keeps that role too, "
                "unless he clearly replaces it with the other one."
            ),
            "criteria": dict(_CHOICES),
        }
        for n in numbers
    }


def _group_choices(
    answers: Mapping[str, Any] | None, numbers: Iterable[Number]
) -> dict[int, set[str]] | None:
    by_cents: dict[int, set[str]] = {}
    for n in numbers:
        raw = (answers or {}).get(n.id)
        label = raw.get("choice") if isinstance(raw, dict) else raw
        label = label.strip().lower() if isinstance(label, str) else None
        if label not in _CHOICES:
            return None
        by_cents.setdefault(n.cents, set()).add(label)
    return by_cents


def labels_from_answers(answers: Mapping[str, Any] | None, numbers: Iterable[Number]) -> dict[int, str] | None:
    """`{cents: role}` from raw or parsed answers, or None when any number has no usable answer."""
    by_cents = _group_choices(answers, numbers)
    if by_cents is None:
        return None
    labels: dict[int, str] = {}
    for cents, choices in by_cents.items():
        meaningful = {c for c in choices if c != "not_money"}
        if len(meaningful) == 1:
            only = next(iter(meaningful))
            labels[cents] = only if only in _AMOUNT_ROLES else "not_spendable"
        else:
            labels[cents] = "not_spendable"
    return labels


def has_label_conflict(answers: Mapping[str, Any] | None, numbers: Iterable[Number]) -> bool:
    """True when two equal-cent tokens disagreed and suppressed an amount role."""
    by_cents = _group_choices(answers, numbers)
    if by_cents is None:
        return False
    for choices in by_cents.values():
        meaningful = {c for c in choices if c != "not_money"}
        if len(meaningful) >= 2 and any(c in _AMOUNT_ROLES for c in meaningful):
            return True
    return False


def roles_from_labels(
    labels: Mapping[int, str] | None,
    *,
    card_message: bool = False,
    open_offer_price_cents: int = 0,
) -> tuple[int | None, str | None, int | None, str | None, int | None, str | None]:
    """`(budget_c, budget_phrase, counter_c, counter_phrase, rej_c, rej_phrase)`; two amounts in one role are none."""
    def only(role: str) -> int | None:
        amounts = [cents for cents, label in (labels or {}).items() if label == role]
        return amounts[0] if len(amounts) == 1 else None

    budget_c, counter_c, rej_c = only("total_budget"), only("item_counter"), only("rejected_price")
    if card_message and open_offer_price_cents:
        open_dollars_c = open_offer_price_cents // 100 * 100
        if budget_c is not None and budget_c >= open_dollars_c:
            budget_c = None
        if counter_c is not None and counter_c >= open_dollars_c:
            counter_c = None

    def phrase(cents: int | None) -> str | None:
        return None if cents is None else f"${cents // 100}"

    return budget_c, phrase(budget_c), counter_c, phrase(counter_c), rej_c, phrase(rej_c)
