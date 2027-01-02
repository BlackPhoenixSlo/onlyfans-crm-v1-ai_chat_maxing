"""The words that say skin is shown, as regex pieces. Imports nothing of ours.

Two readers fail in opposite directions: `vault_catalog_seed` must refuse a free
preview when one of them may apply, `sale_line` may let her claim it only when one
does. So they share the words, and each keeps its own exceptions ("semi-nude").
"""
UNDRESSED = r"naked|topless|undressed|unclothed"
SHOWN = r"bare|exposed|visible"
PARTS = r"breasts?|nipples?|pussy|vulva"
BODY = r"chest|butt|ass|body"
UNDER = r"\b(?:panties|underwear|thongs?|g-?strings?)\b"
BRA = r"\b(?:bras?|bralettes?)\b"
NOTHING_ON = r"\bnothing (?:on|under\w*)\b|\b(?:no|without(?: a)?) clothes\b"
