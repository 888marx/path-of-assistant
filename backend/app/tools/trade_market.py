"""Rank the cheapest listings of a price check and give each a scoped buy link.

`trade_price.price_check` reads the cheapest listings of a trade search; this module
turns them into what the chat needs to propose a real deal: the seller, the asking
price, the mods of each listing, how many of the wanted mods it has, and a `buy_link`
-- the same search with the price cap lowered to that listing's price, so opening it
shows this listing (and anything cheaper or near-identical) instead of thousands of
results.

The trade site has no per-listing permalink; the scoped search is the closest thing
to a "buy this one" link. The purchase itself always happens in game.
"""

from __future__ import annotations

import copy
import json
import math
import re
from typing import Any
from urllib.parse import quote

from app.tools.trade import TRADE_SEARCH_URL

# How many listings the price check reads and how many of them are ranked here.
LISTINGS_SHOWN = 5
# Mod lines shown per listing (the site returns a few dozen for a rare).
MODS_SHOWN = 8

# Trade-site link markup: "[label|value]" is shown as the value; keep the value.
_LINK_RE = re.compile(r"\[([^\[\]]*?)\|([^\[\]]*?)\]")
# A listing's mod hash is "stat.explicit.stat_..."; trade queries use "explicit.stat_...".
_HASH_PREFIX = "stat."
# Price types the site uses; "~b/o" is a buyout (instant purchase), others need contact.
_BUYOUT_TYPES = {"~b/o", "buyout"}


def clean_text(text: Any) -> str:
    """A mod description with the site's link markup resolved to plain text."""
    if not isinstance(text, str):
        return ""
    return _LINK_RE.sub(lambda m: m.group(2), text).strip()


def _stat_id_from_hash(value: Any) -> str | None:
    """The trade stat id of a listing mod hash ("stat.explicit.stat_X" -> "explicit.stat_X")."""
    if not isinstance(value, str) or not value.startswith(_HASH_PREFIX):
        return None
    return value[len(_HASH_PREFIX):] or None


def listing_mods(item: dict[str, Any]) -> list[dict[str, Any]]:
    """Every mod line of a fetched listing item, with its stat id and clean text."""
    mods: list[dict[str, Any]] = []
    for key in ("explicitMods", "implicitMods"):
        for mod in item.get(key) or []:
            if not isinstance(mod, dict):
                continue
            text = clean_text(mod.get("description"))
            if not text:
                continue
            mods.append({"text": text, "id": _stat_id_from_hash(mod.get("hash"))})
    return mods


def wanted_stat_ids(link: dict[str, Any]) -> set[str]:
    """The stat ids the price check's search asked for (the resolved mod filters)."""
    ids: set[str] = set()
    for entry in link.get("resolved_stats") or []:
        if not isinstance(entry, dict):
            continue
        if entry.get("id"):
            ids.add(str(entry["id"]))
        for extra in entry.get("ids") or []:
            if extra:
                ids.add(str(extra))
    return ids


def _price_of(listing_item: dict[str, Any]) -> dict[str, Any] | None:
    """The listing's asking price as a clean {amount, currency, type}, or None."""
    price = (listing_item.get("listing") or {}).get("price") or {}
    try:
        amount = float(price.get("amount"))
    except (TypeError, ValueError):
        return None
    if not math.isfinite(amount) or amount < 0:
        return None
    currency = price.get("currency")
    if not isinstance(currency, str) or not currency:
        return None
    amount = int(amount) if amount.is_integer() else amount
    return {"amount": amount, "currency": currency, "type": price.get("type")}


def build_buy_link(link: dict[str, Any], listing_item: dict[str, Any]) -> dict[str, Any] | None:
    """The same search with the price cap lowered to this listing's price.

    The original search found this listing, so capping the price at its amount can
    only remove dearer listings: the one clicked stays in the results, cheapest
    first, with near-identical items among them. Capping in the listing's own
    currency is always safe (its price is exactly that amount in that currency).
    """
    price = _price_of(listing_item)
    if price is None:
        return None
    payload = copy.deepcopy(link.get("query") or {})
    inner = payload.get("query")
    if not isinstance(inner, dict):
        return None
    filters = inner.setdefault("filters", {})
    trade = filters.get("trade_filters")
    group = (trade.get("filters") if isinstance(trade, dict) else None) or {}
    filters["trade_filters"] = {
        "filters": {**group, "price": {"max": price["amount"], "option": price["currency"]}},
        "disabled": False,
    }
    payload["sort"] = {"price": "asc"}
    url = TRADE_SEARCH_URL.format(league=quote(str(link.get("league") or ""), safe="")) + "?q=" + quote(
        json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    )
    return {
        "url": url,
        "league": link.get("league"),
        "note": (
            "Opens the same search with the price capped at this listing: it shows this listing and "
            "anything cheaper. The trade itself happens in game: contact the seller and trade in "
            "your hideout."
        ),
    }


def _listing_detail(raw: dict[str, Any], link: dict[str, Any], wanted: set[str]) -> dict[str, Any] | None:
    """One ranked listing, or None when it has no usable price."""
    listing = raw.get("listing") or {}
    item = raw.get("item") or {}
    price = _price_of(raw)
    if price is None:
        return None
    account = listing.get("account") or {}
    mods = listing_mods(item)
    matched = [m["text"] for m in mods if m.get("id") and m["id"] in wanted]
    return {
        "price": price,
        "buyout": price.get("type") in _BUYOUT_TYPES,
        "seller": account.get("name"),
        "seller_online": account.get("online"),
        "listed": listing.get("indexed"),
        "item": {
            "name": item.get("name"),
            "type_line": item.get("typeLine") or item.get("baseType"),
            "ilvl": item.get("ilvl"),
            "rarity": item.get("frameTypeId") or item.get("rarity"),
        },
        "mods": [m["text"] for m in mods][:MODS_SHOWN],
        "matched_wanted": matched[:MODS_SHOWN],
        "buy_link": build_buy_link(link, raw),
    }


def rank_listings(items: list[dict[str, Any]], link: dict[str, Any], limit: int = LISTINGS_SHOWN) -> list[dict[str, Any]]:
    """The cheapest listings as buyable deals, best first.

    The trade site returns listings sorted by value, so the input order is the price
    order and a listing that has more of the mods the search asked for is a better
    deal than a cheaper one without them. Unpriced listings are not deals and are
    left out. Every kept listing carries its own scoped `buy_link`.
    """
    wanted = wanted_stat_ids(link)
    scored: list[tuple[int, int, dict[str, Any]]] = []
    for index, raw in enumerate(items):
        if not isinstance(raw, dict):
            continue
        detail = _listing_detail(raw, link, wanted)
        if detail is None:
            continue
        scored.append((-len(detail["matched_wanted"]), index, detail))
    scored.sort(key=lambda row: (row[0], row[1]))
    return [row[2] for row in scored[:limit]]