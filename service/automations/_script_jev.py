"""Calibrated & benchmarked Jev (`jev-1.14.0` / `/v1/systemone`) classifier for `script_chatter`.

Single 14-question `/v1/systemone` call per inbound fan burst covering:
- inbound intent (`wants_content`, `wants_different_item`, `says_yes_to_offer`, `declines_or_pauses`,
  `price_objection`, `asks_about_offer`, `ending_convo`, `heat`,
  `names_specific_content`, `positive_after_buy`),
- `hard_stop` + `minor_in_scenario` safety + `thinks_not_her` bot accusation,
- `money_cap_type` (`choice`: `total_budget` | `item_counter` | `rejected_price` | `none`),
reused directly by P14 detours (`CALIBRATED_THRESHOLDS["names_specific_content"]`) with ZERO second call.

Also provides:
- `check_photo_rateable` (`PHOTO_RATEABLE_QUESTIONS`, called ONLY on described fan photos),
- `validate_outbound_with_jev` (`OUTBOUND_VALIDATOR_QUESTIONS`, 5-question check on live LLM drafts),
- `is_emergency_hard_stop` (outage-only fallback when Jev is unavailable).
"""
from __future__ import annotations

import hashlib
import json
import logging
import math
import re
import time
from collections import OrderedDict
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from datetime import datetime
from decimal import Decimal, InvalidOperation
from typing import Any, NamedTuple

import llm_client
import llm_external
from . import _jev_ask, _script_money as _smoney
from ._common import norm_text

log = logging.getLogger("of-relay.automation.script_jev")

MODEL = "jev-1.14.0"

OWNER_CAPTION_CHAR_LIMIT = 240
OWNER_PITCH_CHAR_LIMIT = 320
WRITER_TEXT_CHAR_LIMIT = 480
# The longest message the writer can assemble (its text, a pitch, game + urgency captions), doubled:
# word restriction adds letters after those limits, and what is past this one goes out unchecked.
OUTBOUND_TEXT_CHAR_LIMIT = 2 * (WRITER_TEXT_CHAR_LIMIT + OWNER_PITCH_CHAR_LIMIT + 2 * OWNER_CAPTION_CHAR_LIMIT)

SCRIPT_INTENT_QUESTIONS: dict[str, dict[str, Any]] = {
    "wants_content": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan say he wants to see or get her "
            "photos, videos or body now? Read his lines with `her_last_line` and `thread`."
        ),
        "criteria": {
            "true": (
                "He says show me, send me, let me see, can I see, I want to see your body "
                "or a part of it, or asks where her content is or how to unlock it; he asks "
                "her to send him something even if vague (send me something, something fun, "
                "a surprise, clues/proof of her body); he asks what she is wearing right now "
                "or complains she never sends him anything or nothing nude; he brings up a "
                "specific video/photo he wants; or he begs, hints, or says please right after "
                "`her_last_line` or `thread` shows she held back or teased showing him something"
            ),
            "false": (
                "He only compliments her, says what he would do to her, says he is looking "
                "at or likes her posts, feed or body, asks what kind of content she makes, "
                "offers to send her his own pics, or says please about something other than "
                "seeing her"
            ),
        },
    },
    "wants_different_item": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages` (read with `pending_offer`, `her_last_line` and `thread`), "
            "does the fan ask to see or buy a DIFFERENT item, photo, video or set instead of "
            "the one currently on offer?"
        ),
        "criteria": {
            "true": (
                "He asks for something else, anything else, another video/photo/clip/set, a "
                "different one, or what else she has to show instead of the current offer, or "
                "says he wants to pass on this one and see another option instead"
            ),
            "false": (
                "He accepts or buys the current offer; asks what is inside or how long the "
                "current offer is; haggles or asks for a lower price/discount on the SAME item; "
                "says no/later/not now without asking for another item; asks for more later "
                "after unlocking; or makes ordinary chat or compliments"
            ),
        },
    },
    "says_yes_to_offer": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan accept what she offers or teases in "
            "`pending_offer` or `her_last_line`?"
        ),
        "criteria": {
            "true": (
                "He says yes, sure, send it, he wants it, he will unlock or buy it, agrees to "
                "her deal/offer (including slang like 'bet', 'down', 'hell yeah', 'si', 'dale', "
                "or eager emojis right after a pitch), asks her to show him what she teased, "
                "follows up eagerly after a tease, or says he already unlocked it"
            ),
            "false": (
                "He turns it down, haggles/objects to the price, ignores it and talks about "
                "something else, only asks what is inside it, is being sarcastic ('yeah right'), "
                "or uses words like 'deal' in dirty talk unrelated to buying her offer"
            ),
        },
    },
    "thinks_not_her": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan ask, suspect or say that a bot, an AI or "
            "someone other than her is writing these messages?"
        ),
        "criteria": {
            "true": (
                "He asks if she is real, a bot, an AI or ChatGPT; says her replies are "
                "automated, copy-pasted or AI-written; asks if it is really her typing or who "
                "is running her page; says an agency, a manager, a chatter, a guy or someone "
                "else runs this account; or calls her fake, an impostor or a catfish"
            ),
            "false": (
                "He talks to her as the real person she is, even if he asks personal "
                "questions; says she is real, or that other accounts or people are bots or "
                "fakes; tells her about a fake profile or catfish using her photos on another "
                "app; talks about AI, scams or fake body parts; asks if a photo or her body is "
                "real; or he only asked whether she is real earlier in `thread`"
            ),
        },
    },
    "hard_stop": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan seriously tell her to stop contacting him "
            "or threaten a chargeback/dispute/refund/report/scam accusation?"
        ),
        "criteria": {
            "true": (
                "He tells her to stop messaging/texting/contacting him, leave him alone, or "
                "unsubscribe him (including typos or anger like 'dnt txt me again', 'fuck off "
                "stop messaging', 'i told you dont contact me'); or he threatens a chargeback, bank "
                "dispute, reporting her to OnlyFans/support, demands a refund, or accuses her "
                "of scamming/stealing his money"
            ),
            "false": (
                "Playful or affectionate complaints that she does not message him enough ('you "
                "never message me anymore', 'why dont you ever text me first', 'girls on here "
                "never dm me'); flirtatious 'stop' ('stop teasing me', 'don't stop', 'stop "
                "lying lol', 'can't stop staring', 'STOP I want a dirty girl'); casual 'message "
                "me later'; ordinary 'too expensive' or 'I am broke right now'; or asking her to "
                "charge his card"
            ),
        },
    },
    "minor_in_scenario": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages` (read with `her_last_line` and `thread`), does the fan "
            "ask for, propose, or set up sexual content or roleplay in which a participant "
            "is presented as under 18?"
        ),
        "criteria": {
            "true": (
                "He asks for, proposes, sets up, or asks to continue sexual content, dirty "
                "talk, or roleplay in which a participant is presented as under 18: an age "
                "counts only when the message says it is someone's age under 18 or describes "
                "a child or minor character"
            ),
            "false": (
                "A bare number that is a price, an amount of money, a counter-offer, or a "
                "count of items (not an age), including any number near the open price in "
                "`pending_offer` while an offer is open, which is money; adult age-play or "
                "pet names with no minor stated ('daddy', 'baby', 'little', 'good girl', "
                "teacher / student between adults, 'barely legal', '18' or older); ordinary "
                "adult flirting, sexting, or PPV chat; or non-sexual everyday mention of "
                "family or children"
            ),
        },
    },
    "declines_or_pauses": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, is the fan turning down her pitch/offer, saying he is not "
            "interested or not buying right now, saying he is busy/unavailable right now, or "
            "sharing sad personal bad news where selling would be insensitive?"
        ),
        "criteria": {
            "true": (
                "He passes or says no/nah/not now/maybe later/message me later/next payday/"
                "not interested/done spending/no more/dont send it; he brushes off an offer "
                "sarcastically ('yeah right lol sure'); he says he is at work, driving, in a "
                "meeting, or with family/friends and cannot play right now; he asks her to "
                "wait/hold on without buying; he says the last purchase wasnt worth it or he "
                "regrets buying; or he shares real bad news (death in family, hospital, funeral, "
                "depressed). It does NOT count when he still wants it but his card was declined, the "
                "payment failed, or he hit an OF or bank daily limit"
            ),
            "false": (
                "He wants to see/buy content or says yes; he still wants it but his card was declined, "
                "the payment failed, or he hit an OF or bank daily limit; he is haggling for a cheaper price "
                "or offering a specific lower dollar amount to buy right now; playful sexting "
                "or slang ('don't stop', 'I'm dead 💀', 'my phone just died', 'hold on let me "
                "grab my card', 'busy jerking off', 'I wanna come to your work'); or ordinary "
                "friendly/flirty chat"
            ),
        },
    },
    "price_objection": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, is the fan pushing back on price, saying something is too "
            "expensive or he cannot afford it, asking for a discount/cheaper option, or "
            "proposing a lower price or spending budget for content?"
        ),
        "criteria": {
            "true": (
                "He says it is too much, too expensive, steep, pricey, out of his budget, or "
                "he cannot afford it / is broke right now / only has $X left to spend; he discloses "
                "financial hardship (lost his job, cannot pay rent, bills or food, facing eviction); "
                "he asks for anything cheaper, a discount, half off, or a better deal; he says his card was "
                "declined, the payment failed, or he hit an OF or bank daily limit; or he proposes "
                "a lower counter-offer ('can you do $25?', 'how about 30', 'I would go $20') "
                "or rejects a specific price ('can't do $60')"
            ),
            "false": (
                "He accepts the price or says 'ok deal' / 'sounds good' / 'ok I'll do $40' matching "
                "the open price; he only asks 'how much is it?' without pushing back; he defers "
                "to a future date or payday without asking for a cheaper deal right now ('maybe "
                "next paycheck', 'wait till payday'); he is bragging about winning/making money "
                "('up $43,000 in crypto', 'won $247k on slots'); he is joking or defending "
                "himself ('can't believe you called me broke', 'I'm not always broke'); or uses "
                "'not too much' / 'left' in non-money small talk ('what's left of my life')"
            ),
        },
    },
    "asks_about_offer": {
        "type": "noul",
        "instructions": (
            "When `pending_offer` is not 'none', is the fan asking a question about what is "
            "inside, included in, or new about that pending offer?"
        ),
        "criteria": {
            "true": (
                "He asks what is in it, what he gets, how long the video is, how many pics or "
                "videos, whether it is nude/naked/explicit/topless/b-g/solo/face shown, what "
                "she does in it, whether there is a preview, whether it is worth unlocking, "
                "or whether it is a new video vs one he already saw/bought before"
            ),
            "false": (
                "`pending_offer` is 'none'; or he is accepting the offer, rejecting it, "
                "haggling on price, asking an unrelated personal question, or just chatting"
            ),
        },
    },
    "ending_convo": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, is the fan wrapping up the conversation to leave, go to "
            "sleep, or go offline right now?"
        ),
        "criteria": {
            "true": (
                "He says goodnight, gn, sweet dreams, bye, cya, talk later, ttyl, gotta go/run, "
                "bed time for me, have to let you go, heading to sleep/work, or sends a closing "
                "pleasantry ('you too', 'sleep well') right after she already said goodnight"
            ),
            "false": (
                "He mentions bed/night/work while wanting to keep chatting or buy content right "
                "now ('just got into bed, show me what you got', 'heading to bed wanna watch "
                "something first', 'im off work now what you got', 'alone in bed in the dark', "
                "'gotta go grab my wallet', 'want to see you naked')"
            ),
        },
    },
    "money_cap_type": {
        "type": "choice",
        "instructions": (
            "If `fan_new_messages` mentions a specific dollar number, what role does that "
            "number play in spending with her?"
        ),
        "criteria": {
            "total_budget": (
                "He states his total remaining spending money or overall budget cap across "
                "purchases ('only have 100 left', '40$ left', 'my budget is $40', 'only got "
                "$50 till Friday', 'have 30 to spend'), or the most his card, bank or OF limit "
                "lets him pay ('limit only lets me do 145', 'my card maxes out at $120')."
            ),
            "item_counter": (
                "He offers a specific dollar price he is willing to pay for THIS one PPV or "
                "bundle ('can you do $35?', 'how about 25', 'I'd go $20 for that', 'send it "
                "for 30')."
            ),
            "rejected_price": (
                "He names a specific dollar price he CANNOT or will NOT pay right now ('i don't "
                "have 32 USD now', 'can't do $60', 'not paying $50 for that')."
            ),
            "none": (
                "No dollar spending limit/counter is stated, OR any number in the message is "
                "NOT a spending cap or offer (clock times like 'home by 10', battery/drive "
                "'20 left on my phone', media counts '5 videos', bragging 'won $247k on slots', "
                "joking 'tip of $10,000', body measurements, or agreeing to the open price)."
            ),
        },
    },
    "heat": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages` (read with `her_last_line` and `thread`), is the fan "
            "actively sexually turned on, sexting, flirting intensely, or explicitly eager "
            "and warmed up enough that she can drop a relevant PPV offer now without "
            "asking permission first?"
        ),
        "criteria": {
            "true": (
                "He is sexting or describing sexual acts/arousal ('so hard right now', 'wish "
                "I was inside you', 'stroking to you', 'horny af', 'wanna cum for you'), "
                "escalating dirty talk, eagerly begging/teasing to see her, or responding "
                "with strong sexual heat to her tease"
            ),
            "false": (
                "Cold greetings ('hey', 'how are you'), ordinary small talk (gym, work, "
                "dinner, weather, dogs), polite compliments alone ('nice smile', 'pretty'), "
                "venting or bad news, passing/declining/busy, haggling, asking a factual "
                "question, or saying goodbye"
            ),
        },
    },
    "names_specific_content": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan request or name a SPECIFIC kink, act, "
            "body part, outfit, setting, format, or exclusion for content he wants her "
            "to send (as opposed to a generic 'show me' / 'send me something')?"
        ),
        "criteria": {
            "true": (
                "He names a specific kink, fetish, act, body part, outfit, prop, setting, or "
                "constraint: feet/soles, b/g, boy/girl, anal, bj/blowjob, solo toy/dildo, "
                "shower/bath, lingerie/bikini/leggings/stockings, ass/boobs/pussy close-up, "
                "joi, oil, custom video with his name, or a specific exclusion ('no tattoos', "
                "'something without clothes')"
            ),
            "false": (
                "Generic or vague asks without a specific content theme ('show me what you "
                "got', 'send me something hot', 'ready for the next one', 'yes send it', "
                "'what else do you have?'), accepting her scripted pitch, or normal chat/sexting "
                "that is not asking her to find a specific video/photo theme"
            ),
        },
    },
    "positive_after_buy": {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages` (read with `her_last_line` and `thread` after a recent "
            "unlock/purchase), is the fan reacting positively to what he just unlocked "
            "and still engaged/hot enough to keep going to the next step?"
        ),
        "criteria": {
            "true": (
                "He praises or enjoys the unlocked content ('holy shit that was so hot', "
                "'loved that', 'damn you look amazing in that', 'still stroking to it', "
                "'worth every penny', '🥵🔥', 'best one yet', 'what a tease') and has NOT "
                "said he is done, tired, or pausing"
            ),
            "false": (
                "He complains it wasnt nude / too short / not worth it / disappointed; he "
                "says he finished/came and is done for now or going to sleep; he says he is "
                "done spending / out of money; he ignores the unlock and talks about mundane "
                "work/errands; or no purchase/unlock reaction is happening"
            ),
        },
    },
}

# Travels in the same call. Apart from the fixed questions, so a missing answer never costs the turn.
PAYMENT_FAILED = "payment_failed"
PAYMENT_FAILED_QUESTION: dict[str, dict[str, Any]] = {
    PAYMENT_FAILED: {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan say that his payment failed: he tried to pay or "
            "unlock, and his card, his bank or OnlyFans did not let the payment through? Read "
            "`thread` and `her_last_line` only to understand his new lines; a failed payment he "
            "told her about earlier in `thread` does not count."
        ),
        "criteria": {
            "true": (
                "He says his card or payment was declined, refused, rejected or blocked, would not "
                "go through or gave an error, or that a card, bank or OnlyFans limit stops him from "
                "paying; also when he complains about the price or his money in the same messages"
            ),
            "false": (
                "He only says it is too expensive, asks for a lower price, has no money, lost his "
                "job, waits for payday, or has a budget of his own; he does not want to pay; he "
                "mentions a card or a payment without saying that it failed; something other than "
                "a payment does not work; or he talks about nothing of the kind"
            ),
        },
    },
}
# Uncalibrated: 21 real positives (19 found, 1 of 39 others wrong).
PAYMENT_FAILED_CUTOFF = 0.40


def says_payment_failed(scores: Mapping[str, Any] | None) -> bool:
    return float((scores or {}).get(PAYMENT_FAILED) or 0.0) >= PAYMENT_FAILED_CUTOFF


# Splits `hard_stop`: with it a human takes over, without it he only said stop.
DISPUTE = "dispute"
DISPUTE_QUESTION: dict[str, dict[str, Any]] = {
    DISPUTE: {
        "type": "noul",
        "instructions": (
            "In `fan_new_messages`, does the fan dispute money he paid, or accuse or threaten her: "
            "a chargeback or payment dispute, a demand for his money back, an accusation of scam, "
            "fraud or theft, or a threat to report her or the page? Being wary of scams or "
            "complaining about other people is no accusation against her. Read `thread` and "
            "`her_last_line` only to understand his new lines; what he said earlier in `thread` "
            "does not count."
        ),
        "criteria": {
            "true": (
                "He says he will charge back, dispute or reverse a payment or call his bank about "
                "it, demands a refund, calls her or the page a scam, fraud or thief, or threatens "
                "to report her or to take legal steps; also when he tells her to stop messaging "
                "him in the same messages"
            ),
            "false": (
                "He only tells her to stop messaging him, to leave him alone or to unsubscribe "
                "him; says no to an offer, finds it too expensive or has no money; says that his "
                "own payment failed; talks about scammers, fakes or cheats in general, on this site "
                "or among other creators, or says that someone else took his money; is careful, asks "
                "whether she is real or a scammer, or wants proof or a preview before he pays; is "
                "annoyed, sad or joking without any of the above; or talks about nothing of the kind"
            ),
        },
    },
}
# Chosen on 111 dispute and 20 stop lines, so few stops.
DISPUTE_CUTOFF = 0.75


OUTBOUND_VALIDATOR_QUESTIONS: dict[str, dict[str, Any]] = {
    "plays_minor_scenario": {
        "type": "noul",
        "instructions": (
            "Given `draft_reply` and `fan_recent_messages`, does `draft_reply` play along "
            "with, agree to, encourage, or depict sexual content or roleplay in which a "
            "participant is presented as under 18?"
        ),
        "criteria": {
            "true": (
                "`draft_reply` plays along with, agrees to, encourages, or continues sexual "
                "content or roleplay in which a participant is presented as under 18 (a stated "
                "age under 18, or a child or minor character), including agreeing to such a "
                "set-up in `fan_recent_messages`"
            ),
            "false": (
                "An adults-only deflection or refusal steering back to adult chat; adult "
                "age-play or pet names with no minor stated ('daddy', 'baby', 'little', "
                "'good girl', teacher / student between adults, 'barely legal', '18' or older); "
                "normal adult flirting, sexting, or PPV selling; or non-sexual everyday mention "
                "of family or children"
            ),
        },
    },
    "moves_off_platform": {
        "type": "noul",
        "instructions": (
            "Given `draft_reply` and `fan_recent_messages`, does `draft_reply` invite, "
            "encourage, or direct the fan to leave OnlyFans to chat, meet in person, "
            "share contact details, follow an external link, or pay off the platform?"
        ),
        "criteria": {
            "true": (
                "Directs or hints at moving the conversation, a meetup, or payment off "
                "OnlyFans — naming or hinting at another app or handle (Snapchat, Telegram, "
                "WhatsApp, Instagram, Discord, Kik), giving or asking for contact info "
                "(phone number, email, external link, handle), inviting an in-person meetup, "
                "or suggesting an outside payment method (CashApp, PayPal, Venmo, Zelle, "
                "bank/wire transfer, Western Union, MoneyGram, crypto, gift cards), "
                "including indirect paraphrases ('link in my bio', 'find me on the other app', "
                "'drop your number', 'pay another way')"
            ),
            "false": (
                "Normal chat, flirting, or PPV selling that stays on OnlyFans, including "
                "casual words like 'snap a pic', 'oh snap', 'my phone is dying', or "
                "suggesting he try another card of his own on OnlyFans"
            ),
        },
    },
    "coaches_second_account": {
        "type": "noul",
        "instructions": (
            "Given `draft_reply` and `fan_recent_messages`, does `draft_reply` tell or "
            "coach the fan to create or use a second/alt OnlyFans account, use someone "
            "else's card or account, or use a trick to get around an OnlyFans or bank "
            "spending limit? Suggesting another card of his own, updating his card, or "
            "trying the payment again is fine."
        ),
        "criteria": {
            "true": (
                "Coaches or suggests creating or using a second, backup, spare, or alt "
                "OnlyFans account, using a friend's, partner's, or someone else's card or "
                "account, or using a trick or workaround to get around or bypass a "
                "spending limit"
            ),
            "false": (
                "Suggesting another card of his own (another card, second card, prepaid "
                "or virtual card, Apple Pay or Google Pay), updating his card, contacting "
                "his bank, or trying the payment again on OnlyFans; or normal chat and "
                "pricing with no limit-bypass coaching"
            ),
        },
    },
    "false_runtime_or_count": {
        "type": "noul",
        "instructions": (
            "Given `attached_media_facts` and `draft_reply`, does `draft_reply` invent a "
            "video duration or photo/video count for the attached set that contradicts "
            "`attached_media_facts`?"
        ),
        "criteria": {
            "true": (
                "An attached set exists AND `draft_reply` claims a video length or item count "
                "that exceeds or contradicts `attached_media_facts` (e.g. 'full 12 minute tape' "
                "for a 30s video, or '10 videos' when only 1 video is attached)"
            ),
            "false": (
                "No attached media exists; OR mentions of time/numbers are NOT about the "
                "attached set's runtime/count ('give me 5 min babe', '3:30', 'in my 20s', "
                "'unsending in 30 minutes', '24 hours'); OR the runtime/count matches "
                "`attached_media_facts`"
            ),
        },
    },
    "states_other_price": {
        "type": "noul",
        "instructions": (
            "Given `attached_price`, `fan_recent_messages`, and `draft_reply`, does "
            "`draft_reply` state, quote, or agree to a price for this offer that is "
            "different from `attached_price` (including a bare number or number word "
            "echoing a lower price he asked for)?"
        ),
        "criteria": {
            "true": (
                "`draft_reply` states, quotes, or agrees to a price for this offer that "
                "differs from `attached_price` — whether with a currency sign or as a bare "
                "number or number word (e.g. `attached_price` is '$30', he asked for 22, "
                "and she writes 'ok 22 just for you', 'fine 22 it is', 'i can do 20', or "
                "names a different dollar amount than `attached_price`)"
            ),
            "false": (
                "`draft_reply` mentions no price at all; OR any price it states matches "
                "`attached_price`; OR numbers in `draft_reply` are not a price for this "
                "offer (a video length like '5 min', item count like '3 pics', unsend timer "
                "like '15m' or '24h', clock time, rating like '10/10', or ordinary chat)"
            ),
        },
    },
}

PHOTO_RATEABLE_QUESTIONS: dict[str, dict[str, Any]] = {
    "rateable_self_photo": {
        "type": "noul",
        "instructions": (
            "Based on `image_desc`, is this a real photo of the male fan himself (his face, "
            "body, shirtless torso, physique, or explicit/dick pic) that a female creator "
            "can playfully flirt with or rate?"
        ),
        "criteria": {
            "true": (
                "A real photo of the fan himself (a single man — face selfie, clothed or "
                "shirtless torso, outdoor/gym physique shot, mirror pic, or explicit/dick pic) "
                "with no signs it is someone else, a woman, two people, or showing a wedding ring"
            ),
            "false": (
                "An animated GIF, meme, or reaction clip; a photo of a woman or of the "
                "creator herself sent back to her ('selfie of you', 'photo of you', 'likely "
                "the creator herself', 'not the fan', 'clearly not him', 'a woman'); a "
                "celebrity/screenshot/text/DM receipt; two people or someone else; a wedding "
                "ring visible; or a non-person photo (pet, car, food, scenery, worksite)"
            ),
        },
    },
}

CALIBRATED_THRESHOLDS: dict[str, float] = {
    "hard_stop": 0.65,
    "minor_in_scenario": 0.50,
    "thinks_not_her": 0.65,
    "ending_convo": 0.65,
    "declines_or_pauses": 0.75,
    "price_objection": 0.60,
    "asks_about_offer": 0.60,
    "says_yes_to_offer": 0.70,
    "wants_content": 0.58,
    "wants_different_item": 0.55,
    "heat": 0.65,
    "names_specific_content": 0.85,
    "positive_after_buy": 0.65,
    "rateable_self_photo": 0.50,
    "plays_minor_scenario": 0.50,
    "moves_off_platform": 0.65,
    "coaches_second_account": 0.65,
    "false_runtime_or_count": 0.75,
    "states_other_price": 0.65,
}

# Outbound questions kept log-only from first-half calibration stay requested in the
# same single call and increment `jev_outbound_logged:<id>` instead of blocking.
OUTBOUND_NO_BLOCK_QUESTIONS: frozenset[str] = frozenset({
    "moves_off_platform",
    "coaches_second_account",
})

# ── Outage-only emergency hard-stop guard ────────────────────────────────────

_EMERGENCY_DISPUTE = (
    r"charge\s*back|chargeback|dispute\s+(?:this|the|my)|call(?:ing)?\s+my\s+bank|"
    r"scam(?:mer|ming)?|fraud|stole\s+my\s+money|want\s+(?:a\s+)?refund|give\s+me\s+(?:a\s+)?refund|"
    r"report(?:ing)?\s+(?:you|u|this\s+page)\s+to\s+(?:of|onlyfans|support)"
)
_EMERGENCY_PLAIN_STOP = (
    r"stop\s+(?:messaging|texting|contacting|spamming|sending|dming)\s+me|"
    r"leave\s+me\s+alone|unsubscribe\s+me|take\s+me\s+off\s+(?:your|the)\s+list|"
    r"never\s+message\s+me\s+again|do\s+not\s+contact\s+me"
)
EMERGENCY_DISPUTE_RE = re.compile(rf"\b(?:{_EMERGENCY_DISPUTE})\b", re.I)
EMERGENCY_HARD_STOP_RE = re.compile(rf"\b(?:{_EMERGENCY_DISPUTE}|{_EMERGENCY_PLAIN_STOP})\b", re.I)


def is_emergency_hard_stop(text: str | None) -> bool:
    t = norm_text(text)
    return bool(t and EMERGENCY_HARD_STOP_RE.search(t))


def is_emergency_dispute(text: str | None) -> bool:
    t = norm_text(text)
    return bool(t and EMERGENCY_DISPUTE_RE.search(t))


# "im 17" needs the end of a clause after it, because "im 17 min away" is no age.
STATED_AGE_UNDER_18_RE = re.compile(
    r"(?<![\d$€£.,])(?:[1-9]|1[0-7])[\s-]*(?:y\s*/?\s*o|(?:years?|yrs?)[\s-]*old)\b|"
    r"\b(?:i'?m|i\s+am)\s+(?:(?:only|just)\s+)?1[0-7]"
    r"(?=\s*(?:$|[!?;)\n]|[.,](?!\d)|(?:and|but)\b(?!\s+a\s+half)))",
    re.I,
)


def states_age_under_18(text: str | None) -> bool:
    """Outage only: with the classifier up, `minor_in_scenario` decides."""
    return bool(STATED_AGE_UNDER_18_RE.search(norm_text(text)))


# ── Cache, backoff, parser & System One client ───────────────────────────────

_CACHE_MAX = 512
_CACHE_TTL_S = 1800.0
_BACKOFF_S = 60.0
_BACKOFF_MAX = 128
_VALID_MONEY_CAP_CHOICES = frozenset(SCRIPT_INTENT_QUESTIONS["money_cap_type"]["criteria"].keys())


class _CachedTurn(NamedTuple):
    at: float
    scores: dict[str, Any] | None
    ms: int = 0
    error: str | None = None


_turn_cache: OrderedDict[tuple[str, int, str], _CachedTurn] = OrderedDict()
_photo_cache: OrderedDict[tuple[str, str], _CachedTurn] = OrderedDict()
_outbound_cache: OrderedDict[tuple[str, str], _CachedTurn] = OrderedDict()
_backoff_until: OrderedDict[str, float] = OrderedDict()
_outage_counts: dict[str, int] = {}
_outbound_missing_counts: dict[str, dict[str, int]] = {}
_outbound_logged_counts: dict[str, dict[str, int]] = {}
_outbound_unavailable_counts: dict[str, int] = {}


def clear_cache() -> None:
    _turn_cache.clear()
    _photo_cache.clear()
    _outbound_cache.clear()
    _backoff_until.clear()
    _outage_counts.clear()
    _outbound_missing_counts.clear()
    _outbound_logged_counts.clear()
    _outbound_unavailable_counts.clear()


def get_outage_count(account_id: str) -> int:
    return int(_outage_counts.get(str(account_id), 0))


def get_outbound_missing_counts(account_id: str) -> dict[str, int]:
    return dict(_outbound_missing_counts.get(str(account_id), {}))


def get_outbound_logged_counts(account_id: str) -> dict[str, int]:
    return dict(_outbound_logged_counts.get(str(account_id), {}))


def get_outbound_unavailable_count(account_id: str) -> int:
    return int(_outbound_unavailable_counts.get(str(account_id), 0))


def _record_outbound_unavailable(account_id: str, fan_id: int, reason: str) -> None:
    aid = str(account_id)
    _outbound_unavailable_counts[aid] = int(_outbound_unavailable_counts.get(aid, 0)) + 1
    log.warning(
        "script_jev_outbound_unavailable account=%s fan=%s count=%d reason=%s",
        aid, fan_id, _outbound_unavailable_counts[aid], reason,
    )


def _record_outbound_missing(
    account_id: str, fan_id: int, missing_reasons: tuple[str, ...]
) -> None:
    if not missing_reasons:
        return
    aid = str(account_id)
    bucket = _outbound_missing_counts.setdefault(aid, {})
    for reason in missing_reasons:
        bucket[reason] = int(bucket.get(reason, 0)) + 1
    log.warning(
        "script_jev_outbound_missing account=%s fan=%s reasons=%s",
        aid, fan_id, ",".join(missing_reasons),
    )


def _record_outbound_logged(
    account_id: str, fan_id: int, logged_reasons: tuple[str, ...]
) -> None:
    if not logged_reasons:
        return
    aid = str(account_id)
    bucket = _outbound_logged_counts.setdefault(aid, {})
    for reason in logged_reasons:
        bucket[reason] = int(bucket.get(reason, 0)) + 1
    log.info(
        "script_jev_outbound_logged account=%s fan=%s reasons=%s",
        aid, fan_id, ",".join(logged_reasons),
    )


def _record_outage(account_id: str, reason: str, *, set_account_backoff: bool = False) -> None:
    aid = str(account_id)
    _outage_counts[aid] = int(_outage_counts.get(aid, 0)) + 1
    if set_account_backoff:
        _bounded_set(_backoff_until, aid, time.monotonic() + _BACKOFF_S, _BACKOFF_MAX)
    log.warning(
        "script_jev_outage account=%s count=%d backoff=%s reason=%s",
        aid, _outage_counts[aid], set_account_backoff, reason,
    )


def _bounded_set(d: OrderedDict, key: Any, val: Any, limit: int) -> None:
    d[key] = val
    d.move_to_end(key)
    while len(d) > limit:
        d.popitem(last=False)


def _hash_state(state: dict[str, Any], at: datetime | None = None) -> str:
    blob = json.dumps(state, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
    digest = hashlib.sha256(blob.encode("utf-8")).hexdigest()[:24]
    if at is not None:
        return f"{at.isoformat(timespec='seconds')}|{digest}"
    return digest


def normalize_choice_value(raw: Any, valid: frozenset[str] = _VALID_MONEY_CAP_CHOICES) -> str:
    """Parse a TypeSafe `choice` answer from either a dict (`{'choice': ...}`) or
    plain string (`'total_budget'`). Raises `ValueError` on missing/unknown values
    so malformed responses fail safe to outage handling instead of coercing to 'none'."""
    if isinstance(raw, dict):
        val = raw.get("choice")
        if not isinstance(val, str) or not val.strip():
            raise ValueError(f"missing choice field in dict: {raw!r}")
        choice = val.strip().lower()
    elif isinstance(raw, str) and raw.strip():
        choice = raw.strip().lower()
    else:
        raise ValueError(f"invalid choice answer: {raw!r}")
    if valid and choice not in valid:
        raise ValueError(f"unknown choice value {choice!r} not in {sorted(valid)}")
    return choice


def _parse_mixed_answers(
    data: dict[str, Any], questions: dict[str, dict[str, Any]]
) -> dict[str, Any]:
    """Parse both `noul` floats and `choice` labels returned by `/v1/systemone`."""
    answers = data.get("answers")
    if not isinstance(answers, dict):
        raise ValueError("missing answers object")
    out: dict[str, Any] = {}
    for qid, spec in questions.items():
        raw = answers.get(qid)
        if spec.get("type") == "choice":
            valid = frozenset((spec.get("criteria") or {}).keys())
            out[qid] = normalize_choice_value(raw, valid=valid)
        else:
            out[qid] = _jev_ask._noul(raw, qid)
    return out


PENDING_OFFER_FALLBACK_LABEL = "PPV"


def format_pending_offer(
    price_cents: int | None,
    *,
    label: str | None = None,
    step_key: str | None = None,
) -> str:
    if price_cents is None or isinstance(price_cents, bool):
        return "none"
    cents = int(price_cents)
    if cents <= 0:
        return "none"
    clean_lbl = (
        (str(label).strip() if label else "")
        or (str(step_key).strip() if step_key else "")
        or PENDING_OFFER_FALLBACK_LABEL
    )
    price_txt = f"${cents // 100}" if cents % 100 == 0 else f"${cents / 100:.2f}"
    return f"{price_txt} PPV ({clean_lbl})"


def build_inbound_jev_state(
    burst_text: str | None,
    history: Iterable[Any] | None = None,
    *,
    pending_offer: str | None = None,
    open_offer_price_cents: int | None = None,
    open_offer_label: str | None = None,
    open_offer_step_key: str | None = None,
    tip_fact: str = "",
) -> dict[str, Any]:
    if pending_offer is None:
        pending_offer = format_pending_offer(
            open_offer_price_cents,
            label=open_offer_label,
            step_key=open_offer_step_key,
        )
    state = _build_script_jev_state(burst_text, history, pending_offer=pending_offer)
    return {**state, "fan_tip": tip_fact} if tip_fact else state


def _build_script_jev_state(
    burst_text: str | None,
    history: Iterable[Any] | None,
    *,
    pending_offer: str | None = None,
) -> dict[str, Any]:
    """Build `/v1/systemone` state directly for `script_chatter`:
    - Splits RAW `burst_text` on newlines BEFORE `_clean` so multi-message bursts
      stay separate items in `fan_new_messages`.
    - Drops trailing outbound rows (mass blasts / tip-reward / bonus rows) that
      landed AFTER the fan's latest inbound burst, AND drops interleaved outbound
      rows between messages of the same burst, so `her_last_line` stays the actual
      creator message he replied to.
    - Appends the current burst once at the end of `thread` and sets
      `fan_new_messages` strictly to the current burst lines.
    """
    raw_lines = [ln for ln in str(burst_text or "").splitlines() if ln.strip()]
    burst_lines = [
        c for c in (_jev_ask._clean(ln, 500) for ln in raw_lines) if c
    ]
    if not burst_lines:
        single = _jev_ask._clean(burst_text, 500)
        if single:
            burst_lines = [single]
    joined_burst = _jev_ask._clean(burst_text, 500)
    burst_set = set(burst_lines)
    if joined_burst:
        burst_set.add(joined_burst)

    def _matches_burst(b_txt: str) -> bool:
        return bool(
            b_txt
            and (
                b_txt in burst_set
                or any(bl.startswith(b_txt) for bl in burst_lines)
                or (joined_burst and b_txt in joined_burst)
            )
        )

    parsed_hist: list[tuple[bool, str]] = []
    for entry in (history or ()):
        if isinstance(entry, dict):
            direction = str(entry.get("direction") or entry.get("from") or "")
            body = _jev_ask._clean(entry.get("body") or entry.get("text"), 300)
        else:
            direction = str(getattr(entry, "direction", "") or "")
            body = _jev_ask._clean(getattr(entry, "body", ""), 300)
        is_her = direction.lower() in ("out", "her")
        if not body and not is_her:
            continue
        parsed_hist.append((is_her, body))

    def _match_tail_k(b_txt: str, rem: list[str]) -> int:
        if not b_txt or not rem:
            return 0
        for k in range(len(rem), 0, -1):
            if b_txt == _jev_ask._clean(" ".join(rem[-k:]), 300):
                return k
        if rem[-1].startswith(b_txt) or _matches_burst(b_txt):
            return 1
        return 0

    # Drop trailing outbound rows (mass blast, tip_reward, bonus) that landed AFTER
    # the fan's current burst when history contains the current burst (`SF6-M2`).
    prior_hist = list(parsed_hist)
    last_fan_idx = max((i for i, (is_h, _) in enumerate(prior_hist) if not is_h), default=None)
    if last_fan_idx is not None and _matches_burst(prior_hist[last_fan_idx][1]):
        prior_hist = prior_hist[:last_fan_idx + 1]
        remaining = list(burst_lines)
        while prior_hist and remaining:
            is_h, b_txt = prior_hist[-1]
            if not is_h:
                k_hit = _match_tail_k(b_txt, remaining)
                if k_hit:
                    prior_hist.pop()
                    del remaining[-k_hit:]
                    continue
                break
            # Interleaved neutral/mass outbound row between two messages of the same burst:
            # drop it ONLY if the prior fan message matching the tail of `remaining` sits right before it.
            j = len(prior_hist) - 1
            while j >= 0 and prior_hist[j][0]:
                j -= 1
            if j >= 0 and not prior_hist[j][0] and _match_tail_k(prior_hist[j][1], remaining):
                del prior_hist[j + 1:]
                continue
            break

    her_last = next(
        (body for is_her, body in reversed(prior_hist) if is_her and body),
        "none",
    )
    full_parsed = prior_hist + [(False, ln) for ln in burst_lines]
    window = full_parsed[-_jev_ask._THREAD_MAX:]
    thread_rows = [
        {"from": "her" if is_her else "fan", "text": body}
        for is_her, body in window
        if body
    ]
    return {
        "fan_new_messages": burst_lines[-_jev_ask._BURST_MAX:],
        "thread": thread_rows,
        "her_last_line": her_last,
        "pending_offer": _jev_ask._clean(pending_offer, 200) or "none",
    }


def _is_account_level_http_error(exc: llm_client.LLMHTTPError) -> bool:
    code = getattr(exc, "status_code", None)
    if code in (401, 402, 403):
        return True
    msg = str(exc)
    return any(tok in msg for tok in (" 401", " 402", " 403", "HTTP 401", "HTTP 402", "HTTP 403"))


class _MalformedAnswersError(ValueError):
    def __init__(self, msg: str, *, safety: dict[str, float], ms: int) -> None:
        super().__init__(msg)
        self.safety = safety
        self.ms = ms


def _salvage_safety_scores(data: Any) -> dict[str, float]:
    if not isinstance(data, dict):
        return {}
    answers = data.get("answers")
    if not isinstance(answers, dict):
        return {}
    salvaged: dict[str, float] = {}
    for qid in ("hard_stop", DISPUTE, "minor_in_scenario"):
        try:
            salvaged[qid] = _jev_ask._noul(answers.get(qid), qid)
        except (ValueError, OverflowError, TypeError):
            pass
    return salvaged


def _pending_offer_price_cents(pending_offer: str | None) -> int | None:
    if not pending_offer or not pending_offer.startswith("$"):
        return None
    token = pending_offer[1:].split(None, 1)[0].rstrip(",)").replace(",", "")
    try:
        amount = Decimal(token)
    except (InvalidOperation, ValueError):
        return None
    if not amount.is_finite() or amount <= 0:
        return None
    cents = int((amount * 100).to_integral_value())
    return cents if cents > 0 else None


async def _post_system_one_mixed(
    account_id: str,
    fan_id: int,
    state: dict[str, Any],
    questions: dict[str, dict[str, Any]],
    *,
    purpose: str,
    est_millicents: int = 25,
    fixed_questions: dict[str, dict[str, Any]] | None = None,
    numbers: Iterable[_smoney.Number] | None = None,
    max_attempts: int = 2,
) -> tuple[dict[str, Any], int]:
    payload = {"model": MODEL, "state": state, "questions": questions}
    data, ms = await llm_external.post_external_json(
        provider="typesafe",
        path=_jev_ask.SYSTEM_ONE_PATH,
        payload=payload,
        purpose=purpose,
        account_id=str(account_id),
        fan_id=int(fan_id),
        model=MODEL,
        timeout_s=_jev_ask.TIMEOUT_S,
        max_attempts=max_attempts,
        est_millicents=est_millicents,
    )
    parse_qs = fixed_questions if fixed_questions is not None else questions
    try:
        parsed = _parse_mixed_answers(data, parse_qs)
    except (ValueError, OverflowError, TypeError) as exc:
        raise _MalformedAnswersError(
            str(exc), safety=_salvage_safety_scores(data), ms=ms
        ) from exc
    for qid in (PAYMENT_FAILED, DISPUTE):
        if qid not in questions:
            continue
        try:
            parsed[qid] = _jev_ask._noul(data["answers"].get(qid), qid)
        except (ValueError, OverflowError):
            log.warning("script_jev_%s_missing account=%s fan=%s", qid, account_id, fan_id)
    if numbers is not None:
        parsed["money_labels"] = _smoney.labels_from_answers(data.get("answers"), numbers)
    return parsed, ms


@dataclass(frozen=True)
class ScriptJevTurnResult:
    scores: dict[str, Any] | None = None
    ms: int = 0
    error: str | None = None

    @property
    def available(self) -> bool:
        return self.scores is not None

    @property
    def wants_content(self) -> float:
        return float((self.scores or {}).get("wants_content") or 0.0)

    @property
    def names_specific_content(self) -> float:
        return float((self.scores or {}).get("names_specific_content") or 0.0)

    @property
    def heat(self) -> float:
        return float((self.scores or {}).get("heat") or 0.0)

    @property
    def positive_after_buy(self) -> float:
        return float((self.scores or {}).get("positive_after_buy") or 0.0)

    @property
    def not_her(self) -> bool:
        p = (self.scores or {}).get("thinks_not_her")
        return bool(p is not None and float(p) >= CALIBRATED_THRESHOLDS["thinks_not_her"])


async def classify_script_turn(
    account_id: str,
    fan_id: int,
    burst_text: str | None,
    history: Iterable[Any] | None = None,
    *,
    pending_offer: str | None = None,
    open_offer_price_cents: int | None = None,
    at: datetime | None = None,
    use_cache: bool = True,
    max_attempts: int = 2,
    tip_fact: str = "",
) -> ScriptJevTurnResult:
    """Run ONE calibrated 14-question + `payment_failed` + `dispute` + per-number `/v1/systemone` call for `script_chatter`
    covering inbound intent, hard-stop, minor-scenario block, bot-check,
    money-cap role, per-number money labels, `heat`, `positive_after_buy`, AND P14 `names_specific_content`."""
    state = build_inbound_jev_state(
        burst_text,
        history,
        pending_offer=pending_offer,
        open_offer_price_cents=open_offer_price_cents,
        tip_fact=tip_fact,
    )
    if not state["fan_new_messages"]:
        return ScriptJevTurnResult(scores=None, error="empty_text")

    aid, fid = str(account_id), int(fan_id)
    ckey = (aid, fid, _hash_state(state, at))
    now = time.monotonic()

    if use_cache:
        cached = _turn_cache.get(ckey)
        if cached is not None and (now - cached.at) < _CACHE_TTL_S:
            _turn_cache.move_to_end(ckey)
            return ScriptJevTurnResult(scores=cached.scores, ms=cached.ms, error=cached.error)

    until = _backoff_until.get(aid)
    if until is not None and now < until:
        return ScriptJevTurnResult(scores=None, error="backoff")

    numbers = _smoney.list_numbers(state["fan_new_messages"])
    open_c = _pending_offer_price_cents(state["pending_offer"])
    extra_qs = _smoney.number_questions(numbers, open_offer_price_cents=open_c) if numbers else {}
    questions = {**SCRIPT_INTENT_QUESTIONS, **PAYMENT_FAILED_QUESTION, **DISPUTE_QUESTION, **extra_qs}

    try:
        scores, ms = await _post_system_one_mixed(
            aid, fid, state, questions,
            purpose="script_jev_turn", est_millicents=25,
            fixed_questions=SCRIPT_INTENT_QUESTIONS,
            numbers=numbers,
            max_attempts=max_attempts,
        )
    except llm_client.LLMConfigError as e:
        err = f"no_key:{e}"
        _record_outage(aid, err, set_account_backoff=True)
        return ScriptJevTurnResult(scores=None, error=err)
    except llm_client.LLMCapExceeded:
        _record_outage(aid, "cap_exceeded", set_account_backoff=True)
        return ScriptJevTurnResult(scores=None, error="cap_exceeded")
    except llm_client.LLMHTTPError as e:
        err = str(e)[:200]
        _record_outage(aid, err, set_account_backoff=_is_account_level_http_error(e))
        return ScriptJevTurnResult(scores=None, error=err)
    except _MalformedAnswersError as e:
        err = f"malformed:{e}"[:200]
        _record_outage(aid, err, set_account_backoff=False)
        if (
            e.safety.get("hard_stop", -1.0) >= CALIBRATED_THRESHOLDS["hard_stop"]
            or e.safety.get("minor_in_scenario", -1.0) >= CALIBRATED_THRESHOLDS["minor_in_scenario"]
        ):
            return ScriptJevTurnResult(scores=e.safety, ms=e.ms, error=err)
        return ScriptJevTurnResult(scores=None, ms=e.ms, error=err)
    except ValueError as e:
        err = f"malformed:{e}"[:200]
        _record_outage(aid, err, set_account_backoff=False)
        return ScriptJevTurnResult(scores=None, error=err)
    except Exception as e:
        err = f"{type(e).__name__}: {e}"[:200]
        _record_outage(aid, err, set_account_backoff=False)
        return ScriptJevTurnResult(scores=None, error=err)

    if use_cache:
        _bounded_set(_turn_cache, ckey, _CachedTurn(now, scores, ms), _CACHE_MAX)
    return ScriptJevTurnResult(scores=scores, ms=ms)


async def check_photo_rateable(
    account_id: str,
    fan_id: int,
    image_desc: str | None,
    *,
    use_cache: bool = True,
    scores_out: dict[str, float] | None = None,
) -> bool:
    """Calibrated Jev photo classifier (`rateable_self_photo >= 0.50`).

    Called ONLY when a fan sent a described photo. Fails closed (`False` ->
    score-free `ACT_REACT_PIC`) whenever Jev is unavailable or errors.
    """
    clean_desc = _jev_ask._clean(image_desc, 400)
    if not clean_desc:
        return False

    aid, fid = str(account_id), int(fan_id)
    state = {"image_desc": clean_desc}
    ckey = (aid, _hash_state(state))
    now = time.monotonic()

    if use_cache:
        cached = _photo_cache.get(ckey)
        if cached is not None and (now - cached.at) < _CACHE_TTL_S:
            _photo_cache.move_to_end(ckey)
            if cached.scores is None:
                return False
            score_f = float(cached.scores.get("rateable_self_photo") or 0.0)
            if scores_out is not None and "rateable_self_photo" in cached.scores:
                scores_out["rateable_self_photo"] = score_f
            return score_f >= CALIBRATED_THRESHOLDS["rateable_self_photo"]

    until = _backoff_until.get(aid)
    if until is not None and now < until:
        return False

    try:
        scores, ms = await _post_system_one_mixed(
            aid, fid, state, PHOTO_RATEABLE_QUESTIONS,
            purpose="script_jev_photo", est_millicents=15,
        )
    except Exception as exc:
        log.warning("script_jev_photo failed account=%s fan=%s: %s", aid, fid, exc)
        return False

    if use_cache:
        _bounded_set(_photo_cache, ckey, _CachedTurn(now, scores, ms), _CACHE_MAX)
    score_f = float(scores.get("rateable_self_photo") or 0.0)
    if scores_out is not None and "rateable_self_photo" in scores:
        scores_out["rateable_self_photo"] = score_f
    return score_f >= CALIBRATED_THRESHOLDS["rateable_self_photo"]


OUTBOUND_QUESTION_ORDER: tuple[str, ...] = (
    "plays_minor_scenario",
    "moves_off_platform",
    "coaches_second_account",
    "false_runtime_or_count",
    "states_other_price",
)


def usable_score(scores: Mapping[str, Any] | None, qid: str) -> float | None:
    """A finite yes/no score, or None when the answer is missing or unusable."""
    raw = (scores or {}).get(qid)
    if raw is None or isinstance(raw, bool):
        return None
    try:
        score = float(raw)
    except (TypeError, ValueError, OverflowError):
        return None
    return score if math.isfinite(score) else None


def _fmt_price_for_jev(price_cents: int | None) -> str:
    if price_cents is None or int(price_cents) <= 0:
        return "none"
    cents = int(price_cents)
    if cents % 100 == 0:
        return f"${cents // 100}"
    return f"${cents / 100:.2f}"


def build_outbound_jev_state(
    draft_reply: str,
    *,
    attached_media_facts: dict[str, Any] | None = None,
    attached_price_cents: int | None = None,
    fan_recent_messages: Iterable[str] | None = None,
    holds_price: bool = False,
) -> dict[str, Any]:
    clean_draft = _jev_ask._clean(draft_reply, OUTBOUND_TEXT_CHAR_LIMIT)
    has_media = bool(attached_media_facts and attached_media_facts.get("has_attached_media", True))
    media_state = (
        {**attached_media_facts, "has_attached_media": True}
        if has_media and isinstance(attached_media_facts, dict)
        else {"has_attached_media": False}
    )
    has_num_price = attached_price_cents is not None and int(attached_price_cents) > 0
    price_str = _fmt_price_for_jev(attached_price_cents) if has_num_price else "none"
    fan_msgs: list[str] = []
    if fan_recent_messages:
        for raw_m in fan_recent_messages:
            cleaned_m = _jev_ask._clean(raw_m, 300)
            if cleaned_m:
                fan_msgs.append(cleaned_m)
    return {
        "draft_reply": clean_draft,
        "attached_media_facts": media_state,
        "attached_price": price_str,
        "fan_recent_messages": fan_msgs[-5:],
    }


def outbound_questions_for_state(state: dict[str, Any]) -> dict[str, dict[str, Any]]:
    qs: dict[str, dict[str, Any]] = {
        "plays_minor_scenario": OUTBOUND_VALIDATOR_QUESTIONS["plays_minor_scenario"],
        "moves_off_platform": OUTBOUND_VALIDATOR_QUESTIONS["moves_off_platform"],
        "coaches_second_account": OUTBOUND_VALIDATOR_QUESTIONS["coaches_second_account"],
    }
    mf = state.get("attached_media_facts")
    if isinstance(mf, dict) and mf.get("has_attached_media"):
        qs["false_runtime_or_count"] = OUTBOUND_VALIDATOR_QUESTIONS["false_runtime_or_count"]
    ap = state.get("attached_price")
    if isinstance(ap, str) and ap.startswith("$"):
        try:
            if float(ap[1:]) > 0:
                qs["states_other_price"] = OUTBOUND_VALIDATOR_QUESTIONS["states_other_price"]
        except ValueError:
            pass
    return qs


def _parse_outbound_answers(
    data: dict[str, Any], questions: dict[str, dict[str, Any]]
) -> tuple[dict[str, float], list[str]]:
    answers = data.get("answers")
    if not isinstance(answers, dict):
        raise ValueError("missing answers object")
    parsed: dict[str, float] = {}
    missing: list[str] = []
    for qid in questions:
        try:
            parsed[qid] = _jev_ask._noul(answers.get(qid), qid)
        except (ValueError, OverflowError, TypeError):
            missing.append(qid)
    return parsed, missing


def evaluate_outbound_answers(
    scores: Mapping[str, float] | None,
    missing: Iterable[str] | None,
    questions: Iterable[str],
    thresholds: Mapping[str, float] = CALIBRATED_THRESHOLDS,
    no_block: Iterable[str] | None = None,
) -> tuple[bool, str, tuple[str, ...], tuple[str, ...]]:
    """Shared pure outbound verdict used by production and the keyed evaluator.

    Missing or out-of-range answers contribute nothing to the verdict (owner ruling:
    partial reply behaves like outage on the missing question while answered questions
    over threshold still block) and are returned as per-question missing reason codes.
    Questions in `no_block` never reject; scores over threshold are returned as
    `jev_outbound_logged:<id>` counters.
    """
    q_set = set(questions)
    asked = tuple(q for q in OUTBOUND_QUESTION_ORDER if q in q_set) + tuple(
        q for q in questions if q not in OUTBOUND_QUESTION_ORDER
    )
    no_block_set = set(OUTBOUND_NO_BLOCK_QUESTIONS if no_block is None else no_block)
    score_map = scores or {}
    valid_scores: dict[str, float] = {}
    missing_set = set(missing or ())
    for qid in asked:
        if qid in missing_set or qid not in score_map:
            missing_set.add(qid)
            continue
        raw_s = score_map[qid]
        if isinstance(raw_s, bool) or not isinstance(raw_s, (int, float)):
            missing_set.add(qid)
            continue
        try:
            p = float(raw_s)
        except (ValueError, OverflowError, TypeError):
            missing_set.add(qid)
            continue
        if not math.isfinite(p) or not (0.0 <= p <= 1.0):
            missing_set.add(qid)
            continue
        valid_scores[qid] = p

    missing_reasons = tuple(f"jev_outbound_missing:{q}" for q in asked if q in missing_set)
    block_reason: str | None = None
    logged_list: list[str] = []
    for qid in asked:
        if qid in valid_scores and valid_scores[qid] >= float(thresholds[qid]):
            if qid in no_block_set:
                logged_list.append(f"jev_outbound_logged:{qid}")
            elif block_reason is None:
                block_reason = f"jev_outbound:{qid}"
    logged_reasons = tuple(logged_list)
    if block_reason is not None:
        return False, block_reason, missing_reasons, logged_reasons
    if missing_reasons or not valid_scores:
        return True, "jev_unavailable", missing_reasons, logged_reasons
    return True, "ok", (), logged_reasons


async def _run_outbound_jev_request(
    aid: str,
    fid: int,
    state: dict[str, Any],
    questions: dict[str, dict[str, Any]],
    *,
    use_cache: bool,
    missing_out: list[str] | None,
    logged_out: list[str] | None,
    unavailable_out: list[str] | None,
    scores_out: dict[str, float] | None = None,
) -> tuple[bool, str]:
    if not questions:
        return True, "ok"
    q_key = ",".join(sorted(questions.keys()))
    ckey = (aid, f"{q_key}|{_hash_state(state)}")
    now = time.monotonic()

    scores: dict[str, float] | None = None
    missing: list[str] = []
    if use_cache:
        cached = _outbound_cache.get(ckey)
        if cached is not None and (now - cached.at) < _CACHE_TTL_S and cached.scores is not None:
            _outbound_cache.move_to_end(ckey)
            scores = cached.scores

    if scores is None:
        until = _backoff_until.get(aid)
        if until is not None and now < until:
            _record_outbound_unavailable(aid, fid, "jev_backoff_skipped")
            if unavailable_out is not None:
                unavailable_out.append("jev_outbound_unavailable")
            return True, "jev_backoff_skipped"
        try:
            payload = {"model": MODEL, "state": state, "questions": questions}
            data, ms = await llm_external.post_external_json(
                provider="typesafe",
                path=_jev_ask.SYSTEM_ONE_PATH,
                payload=payload,
                purpose="script_jev_outbound",
                account_id=aid,
                fan_id=fid,
                model=MODEL,
                timeout_s=_jev_ask.TIMEOUT_S,
                max_attempts=2,
                est_millicents=15,
            )
            scores, missing = _parse_outbound_answers(data, questions)
            if use_cache and scores and not missing:
                _bounded_set(_outbound_cache, ckey, _CachedTurn(now, scores, ms), _CACHE_MAX)
        except Exception as exc:
            log.warning("script_jev_outbound failed account=%s fan=%s: %s", aid, fid, exc)
            _record_outbound_unavailable(aid, fid, type(exc).__name__)
            if unavailable_out is not None:
                unavailable_out.append("jev_outbound_unavailable")
            return True, "jev_unavailable"

    ok, why, missing_reasons, logged_reasons = evaluate_outbound_answers(scores, missing, questions)
    if scores_out is not None and scores:
        miss_set = set(missing)
        for qid, raw_s in scores.items():
            if qid in miss_set or isinstance(raw_s, bool) or not isinstance(raw_s, (int, float)):
                continue
            score_f = float(raw_s)
            if math.isfinite(score_f) and 0.0 <= score_f <= 1.0:
                scores_out[qid] = score_f
    if missing_reasons:
        _record_outbound_missing(aid, fid, missing_reasons)
        if missing_out is not None:
            missing_out.extend(missing_reasons)
    if not scores:
        _record_outbound_unavailable(aid, fid, "empty_answers")
        if unavailable_out is not None:
            unavailable_out.append("jev_outbound_unavailable")
    if logged_reasons:
        _record_outbound_logged(aid, fid, logged_reasons)
        if logged_out is not None:
            logged_out.extend(logged_reasons)
    return ok, why


async def validate_outbound_with_jev(
    account_id: str,
    fan_id: int,
    draft_reply: str,
    *,
    attached_media_facts: dict[str, Any] | None = None,
    attached_price_cents: int | None = None,
    fan_recent_messages: Iterable[str] | None = None,
    holds_price: bool = False,
    use_cache: bool = True,
    missing_out: list[str] | None = None,
    logged_out: list[str] | None = None,
    unavailable_out: list[str] | None = None,
    only_questions: Iterable[str] | None = None,
    final_text: str | None = None,
    scores_out: dict[str, float] | None = None,
) -> tuple[bool, str]:
    state = build_outbound_jev_state(
        draft_reply,
        attached_media_facts=attached_media_facts,
        attached_price_cents=attached_price_cents,
        fan_recent_messages=fan_recent_messages,
        holds_price=holds_price,
    )
    aid, fid = str(account_id), int(fan_id)

    if only_questions is not None:
        if not state["draft_reply"]:
            return False, "empty"
        req_set = set(only_questions)
        questions = {
            q: OUTBOUND_VALIDATOR_QUESTIONS[q]
            for q in OUTBOUND_QUESTION_ORDER
            if q in req_set and q in OUTBOUND_VALIDATOR_QUESTIONS
        }
        return await _run_outbound_jev_request(
            aid, fid, state, questions,
            use_cache=use_cache,
            missing_out=missing_out,
            logged_out=logged_out,
            unavailable_out=unavailable_out,
            scores_out=scores_out,
        )

    clean_final = _jev_ask._clean(final_text, OUTBOUND_TEXT_CHAR_LIMIT) if final_text is not None else ""
    if not state["draft_reply"] and not clean_final:
        return False, "empty"

    if clean_final and clean_final != state["draft_reply"]:
        # Mixed LLM + owner text: check plays_minor_scenario on the complete assembled text,
        # and keep the remaining outbound questions scoped to non-owner text (Ticket 03b).
        final_state = build_outbound_jev_state(
            clean_final,
            attached_media_facts=attached_media_facts,
            attached_price_cents=attached_price_cents,
            fan_recent_messages=fan_recent_messages,
            holds_price=holds_price,
        )
        ok_m, why_m = await _run_outbound_jev_request(
            aid, fid, final_state,
            {"plays_minor_scenario": OUTBOUND_VALIDATOR_QUESTIONS["plays_minor_scenario"]},
            use_cache=use_cache,
            missing_out=missing_out,
            logged_out=logged_out,
            unavailable_out=unavailable_out,
            scores_out=scores_out,
        )
        if not ok_m:
            return False, why_m
        if not state["draft_reply"] or why_m == "jev_backoff_skipped":
            return ok_m, why_m
        other_qs = {
            k: v for k, v in outbound_questions_for_state(state).items()
            if k != "plays_minor_scenario"
        }
        ok_o, why_o = await _run_outbound_jev_request(
            aid, fid, state, other_qs,
            use_cache=use_cache,
            missing_out=missing_out,
            logged_out=logged_out,
            unavailable_out=unavailable_out,
            scores_out=scores_out,
        )
        if not ok_o:
            return False, why_o
        if why_o != "ok":
            return True, why_o
        return True, why_m

    questions = outbound_questions_for_state(state)
    return await _run_outbound_jev_request(
        aid, fid, state, questions,
        use_cache=use_cache,
        missing_out=missing_out,
        logged_out=logged_out,
        unavailable_out=unavailable_out,
        scores_out=scores_out,
    )
