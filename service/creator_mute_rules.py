"""service/creator_mute_rules.py — pure classification rules for creator_mute:
Jev question set, OF profile summary, deterministic slam-dunk rules, and the
Jev-score decision. No I/O; creator_mute owns OF, Jev and the DB.
"""
from __future__ import annotations

import math
import re
from typing import Any

# ── deterministic-rule thresholds ───────────────────────────────────────────
PAID_PAGE_MIN_POSTS = 5
STOREFRONT_MIN_POSTS = 30
STOREFRONT_MIN_MEDIA = 30
STOREFRONT_MIN_FAVORITES = 500
STOREFRONT_MIN_SUBSCRIBERS = 50
CREATOR_FLAG_MIN_POSTS = 3

# ── Jev-score decision thresholds ───────────────────────────────────────────
JEV_PROMO_MIN = 0.75
JEV_IMG_MIN = 0.70
JEV_IMG_MODEL_MIN = 0.70
JEV_POSTS_MIN = 3
JEV_POSTS_MODEL_MIN = 0.80
JEV_MODEL_STRONG = 0.92
JEV_MODEL_STRONG_IMG_MIN = 0.45

PROMO_HTML_RE = re.compile(r"m-editor-|onlyfans\.com/|<strong>|<em>", re.I)
# Only OF's rich-text mass-message editor markup is a creator-only signal; a
# bare onlyfans.com/ link or bold text is something a fan can paste too. Matched
# as a class attribute: typed text "m-editor-" is not markup.
PROMO_STRONG_HTML_RE = re.compile(r"""class=["'][^"']*\bm-editor-""", re.I)
_TAG_RE = re.compile(r"<[^>]+>")
_WS_RE = re.compile(r"\s+")

BASE_QUESTIONS: dict[str, dict[str, Any]] = {
    "is_of_model_or_creator": {
        "type": "noul",
        "instructions": (
            "Based on `profile`, `messages`, and any profile images (`profile_avatar`, "
            "`profile_header`) provided, is this OnlyFans account a content creator, "
            "adult model, or promo/agency page rather than an ordinary fan/subscriber?"
        ),
        "criteria": {
            "true": (
                "An OnlyFans model, adult content creator, spicy performer, or creator promo/S4S/"
                "agency page. Evidence includes creator/model branding or display name ('DM me', "
                "'VIP', 'free page', 'promo', 'creators', model persona), bio advertising content/"
                "customs/VIP/sexting/links/menus/S4S/top %, active creator posts/photos/videos/"
                "likes/stories/performer flags, glamour/lingerie/nude/promotional/watermarked "
                "avatar or header banner images, or messages pitching their own content, body, "
                "PPVs, free page, VIP, shoutouts, sales, or collabs."
            ),
            "false": (
                "An ordinary fan/subscriber who consumes content rather than running a model/"
                "creator page: plain fan username (often u12345678 or a guy's handle), 0 or "
                "few posts, empty or personal fan bio (e.g. 'here to explore my kinks', "
                "'California dude', 'just chilling', 'don't know what to say'), ordinary "
                "personal/casual avatar (or no images), and fan-like messages (flirting with "
                "our model, complimenting her, asking about her, chatting as a customer). "
                "IMPORTANT: On OnlyFans, ordinary fans frequently carry is_verified=true, "
                "is_performer=true, is_real_performer=true, or can_earn=true even with 0-3 "
                "posts and no storefront — those OF flags ALONE are NOT evidence of a model; "
                "only answer true if their bio, active posts, page images, or messages clearly "
                "show them presenting or promoting as a creator/model/agency."
            ),
        },
    },
    "is_promo_or_creator_pitch": {
        "type": "noul",
        "instructions": (
            "Looking at `messages` and `profile`, is this account sending creator promo blasts, "
            "advertising an OnlyFans page/VIP/PPV/S4S, or messaging like a creator pitching to fans?"
        ),
        "criteria": {
            "true": (
                "Messages advertise a page, free link, VIP, PPV, bundle, sale, wheel/game, "
                "sexting session, S4S/promo/collab, promote another creator, or read like a "
                "mass creator blast ('unlock this', 'check my page', 'free right now', etc.)."
            ),
            "false": (
                "No messages exist, or messages read like a normal fan chatting with a model "
                "(greetings, compliments, answering her questions, flirting as a customer)."
            ),
        },
    },
    "looks_like_model_page_image": {
        "type": "noul",
        "instructions": (
            "Looking at `profile_avatar` and `profile_header`, do the page images look like an "
            "OnlyFans model/creator storefront (glamour/lingerie/sexy/nude modeling shoot, "
            "promo banner with text/VIP/subscribe graphics, creator watermark, or staged creator photos)?"
        ),
        "criteria": {
            "true": (
                "At least one image clearly looks like an OnlyFans model/creator storefront: "
                "sexy/lingerie/nude/boudoir/glamour modeling photo, promotional banner with "
                "text/links/VIP/subscribe callouts, creator watermark, or staged promo shoot."
            ),
            "false": (
                "Images look like an ordinary fan or non-creator (casual guy selfie, car, pet, "
                "landscape, meme, sports, generic/blank picture, or everyday non-promotional snap)."
            ),
        },
    },
}


def strip_html(text: str | None) -> str:
    if not text:
        return ""
    return _WS_RE.sub(" ", _TAG_RE.sub(" ", str(text))).strip()


def num_price(val: Any) -> float:
    if isinstance(val, bool) or val is None:
        return 0.0
    try:
        f = float(val)
        return f if math.isfinite(f) and f > 0 else 0.0
    except (TypeError, ValueError):
        return 0.0


def int_val(val: Any) -> int:
    if isinstance(val, bool) or val is None:
        return 0
    try:
        return max(0, int(val))
    except (TypeError, ValueError):
        return 0


def of_spent_cents(user: dict[str, Any]) -> int:
    """Extract fan spend reported on OF's `subscribedOnData` (cents), if present."""
    sod = user.get("subscribedOnData")
    if not isinstance(sod, dict):
        return 0
    best = 0.0
    for k in ("totalSumm", "subscribesSumm", "tipsSumm", "messagesSumm", "postsSumm"):
        v = num_price(sod.get(k))
        if v > best:
            best = v
    return int(round(best * 100))


def avatar_url(user: dict[str, Any]) -> str | None:
    thumbs = user.get("avatarThumbs") if isinstance(user.get("avatarThumbs"), dict) else {}
    raw = user.get("avatar") or thumbs.get("c144") or thumbs.get("c50")
    if isinstance(raw, str) and raw.startswith(("http://", "https://")):
        return raw
    return None


def header_url(user: dict[str, Any]) -> str | None:
    thumbs = user.get("headerThumbs") if isinstance(user.get("headerThumbs"), dict) else {}
    raw = user.get("header") or thumbs.get("w760") or thumbs.get("w480")
    if isinstance(raw, str) and raw.startswith(("http://", "https://")):
        return raw
    return None


def has_full_profile(user: dict[str, Any]) -> bool:
    """True when an OF user dict already carries profile-page fields (e.g. from
    `/subscriptions/subscribers` or `get_user`) rather than a thin `/chats` stub."""
    if not isinstance(user, dict) or not user:
        return False
    return (
        ("postsCount" in user or "mediasCount" in user)
        and ("subscribePrice" in user or "isPerformer" in user or "canEarn" in user)
        and ("about" in user or "header" in user or "headerThumbs" in user)
    )


def fan_source(user: dict[str, Any]) -> str:
    """Fan.source for an OF user dict (same mapping as the chat scrape)."""
    if user.get("subscribedOn"):
        return "fan"
    if user.get("subscribedBy"):
        return "creator_we_follow"
    return "onlyfans"


def build_profile_summary(user: dict[str, Any], *, source: str = "onlyfans") -> dict[str, Any]:
    return {
        "name": str(user.get("name") or "")[:120],
        "username": str(user.get("username") or "")[:80],
        "bio": strip_html(user.get("about"))[:600],
        "location": str(user.get("location") or "")[:80],
        "website": str(user.get("website") or "")[:160],
        "is_verified": bool(user.get("isVerified")),
        "is_performer": bool(user.get("isPerformer")),
        "is_real_performer": bool(user.get("isRealPerformer")),
        "can_earn": bool(user.get("canEarn")),
        "subscribe_price_usd": round(num_price(user.get("subscribePrice")), 2),
        "posts_count": int_val(user.get("postsCount")),
        "photos_count": int_val(user.get("photosCount")),
        "videos_count": int_val(user.get("videosCount")),
        "audios_count": int_val(user.get("audiosCount")),
        "medias_count": int_val(user.get("mediasCount")),
        "favorites_count": int_val(user.get("favoritesCount")),
        "subscribers_count": int_val(user.get("subscribersCount")),
        "has_stories": bool(user.get("hasStories")),
        "has_pinned_posts": bool(user.get("hasPinnedPosts")),
        "paid_feed": bool(user.get("paidFeed")),
        "tips_enabled": bool(user.get("tipsEnabled")),
        "has_promotions": bool(user.get("promotions")),
        "has_bundles": bool(user.get("subscriptionBundles")),
        "source": str(source or "onlyfans"),
        "we_follow_them": bool(user.get("subscribedBy")),
        "they_follow_us": bool(user.get("subscribedOn")),
    }


def jev_profile_view(profile: dict[str, Any]) -> dict[str, Any]:
    """The profile as Jev sees it. On 0-post fan accounts OF reports huge
    favoritesCount totals that mislead Jev into seeing creator traction."""
    if profile["posts_count"] > 0:
        return profile
    return {**profile, "favorites_count": 0}


def has_creator_profile_flags(p: dict[str, Any]) -> bool:
    return bool(
        p["is_performer"]
        or p["is_real_performer"]
        or p["can_earn"]
        or p["is_verified"]
        or p["posts_count"] >= CREATOR_FLAG_MIN_POSTS
        or p["medias_count"] >= CREATOR_FLAG_MIN_POSTS
        or p["has_stories"]
        or p["paid_feed"]
        or p["has_promotions"]
        or p["has_bundles"]
    )


def deterministic_rule(
    profile: dict[str, Any],
    messages: list[dict[str, Any]],
    *,
    has_images: bool,
) -> tuple[bool | None, str, float, str]:
    """Fast deterministic classification for slam-dunk models and blank fans.
    Returns (is_model_or_None, method, score, reason)."""
    price = profile["subscribe_price_usd"]
    posts = profile["posts_count"]
    media_total = profile["photos_count"] + profile["videos_count"] + profile["audios_count"]

    if price > 0 and posts >= PAID_PAGE_MIN_POSTS:
        return (
            True,
            "rule:paid_creator_page",
            1.0,
            f"paid creator page (${price:.2f}/mo, {posts} posts)",
        )

    for m in messages:
        if num_price(m.get("price_usd")) > 0:
            return (
                True,
                "rule:sent_ppv",
                1.0,
                f"sent paid PPV (${num_price(m.get('price_usd')):.2f})",
            )

    for m in messages:
        if m.get("has_strong_promo_html"):
            return (
                True,
                "rule:promo_html",
                0.98,
                "sent OF promo-editor blast",
            )

    if (
        (profile["is_real_performer"] or profile["can_earn"] or profile["is_performer"])
        and posts >= STOREFRONT_MIN_POSTS
        and max(media_total, profile["medias_count"]) >= STOREFRONT_MIN_MEDIA
        and (
            profile["favorites_count"] >= STOREFRONT_MIN_FAVORITES
            or profile["subscribers_count"] >= STOREFRONT_MIN_SUBSCRIBERS
        )
    ):
        return (
            True,
            "rule:active_creator_storefront",
            0.99,
            f"active creator page ({posts} posts, {profile['favorites_count']} likes)",
        )

    is_blank = (
        price == 0
        and posts == 0
        and media_total == 0
        and profile["medias_count"] == 0
        and not profile["is_verified"]
        and not profile["is_performer"]
        and not profile["is_real_performer"]
        and not profile["can_earn"]
        and not profile["has_stories"]
        and not profile["paid_feed"]
        and not profile["has_promotions"]
        and not profile["has_bundles"]
        and not profile["bio"]
        and not profile["website"]
        and not has_images
        and not messages
        and profile["source"] != "creator_we_follow"
    )
    if is_blank:
        return (
            False,
            "rule:blank_fan",
            0.0,
            "blank fan profile (0 posts, no bio/images/messages)",
        )

    return None, "", 0.0, ""


def decide_from_jev(
    profile: dict[str, Any],
    scores: dict[str, float],
    images_checked: list[str],
    messages_checked: int,
) -> tuple[bool, float, str]:
    p_model = float(scores.get("is_of_model_or_creator", 0.0))
    p_promo = float(scores.get("is_promo_or_creator_pitch", 0.0))
    p_img = float(scores.get("looks_like_model_page_image", 0.0))

    parts = [f"model {round(p_model * 100)}%"]
    if messages_checked:
        parts.append(f"promo {round(p_promo * 100)}%")
    if images_checked:
        parts.append(f"img {round(p_img * 100)}%")
    score_txt = " · ".join(parts)

    posts = int(profile.get("posts_count") or 0)
    has_bio = bool((profile.get("bio") or "").strip())
    if p_promo >= JEV_PROMO_MIN:
        is_model = True
    elif p_img >= JEV_IMG_MIN and p_model >= JEV_IMG_MODEL_MIN:
        is_model = True
    elif posts >= JEV_POSTS_MIN and p_model >= JEV_POSTS_MODEL_MIN:
        is_model = True
    elif p_model >= JEV_MODEL_STRONG and (has_bio or posts >= 1 or p_img >= JEV_MODEL_STRONG_IMG_MIN):
        is_model = True
    else:
        is_model = False
    top_score = max(p_model, p_promo, p_img if p_model >= JEV_IMG_MODEL_MIN else 0.0)
    if is_model:
        why = f"Jev {score_txt} — model/creator detected"
    else:
        why = f"Jev {score_txt} — regular fan"
    return is_model, round(top_score, 3), why
