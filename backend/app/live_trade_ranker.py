"""Fetch live PoE 2 trade listings and rank them by exact headless PoB2 DPS/EHP gain."""

from __future__ import annotations

import asyncio
from typing import Any
from urllib.parse import quote

from app.item_trial import _slot_row
from app.tools.trade import TRADE_SITE
from app.tools.trade_price import fetch_trade_listings
from app.weighted_trade import (
    _REASONS,
    _classify_mod_focus,
    _make_focus_preset,
    _weigh,
    pob_slot,
)

_FRAME_TYPE_RARITY = {
    0: "NORMAL",
    1: "MAGIC",
    2: "RARE",
    3: "UNIQUE",
    9: "RELIC",
}


def _clean_mod_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for entry in raw:
        if isinstance(entry, str):
            for part in entry.splitlines():
                line = part.strip()
                if line:
                    out.append(line)
    return out


def _extract_quality(item: dict[str, Any]) -> str | None:
    for prop in item.get("properties") or []:
        if not isinstance(prop, dict):
            continue
        if str(prop.get("name") or "").strip().lower() == "quality":
            vals = prop.get("values") or []
            if vals and isinstance(vals[0], list) and vals[0]:
                raw = str(vals[0][0]).strip().lstrip("+").rstrip("%")
                if raw.isdigit():
                    return raw
    return None


def listing_to_pob_text(raw_entry: dict[str, Any]) -> str:
    """Convert a fetched api/trade2 listing entry into PoB2 item text."""
    item = raw_entry.get("item") if isinstance(raw_entry.get("item"), dict) else raw_entry
    rarity = str(item.get("rarity") or "").strip().upper()
    if rarity not in {"NORMAL", "MAGIC", "RARE", "UNIQUE", "RELIC"}:
        rarity = _FRAME_TYPE_RARITY.get(int(item.get("frameType") or 2), "RARE")

    name = str(item.get("name") or "").strip()
    base_type = str(item.get("baseType") or item.get("typeLine") or "").strip()

    lines = [f"Rarity: {rarity}"]
    if name:
        lines.append(name)
    if base_type:
        lines.append(base_type)

    quality = _extract_quality(item)
    if quality:
        lines.append(f"Quality: +{quality}%")
    ilvl = item.get("ilvl")
    if isinstance(ilvl, int) and ilvl > 0:
        lines.append(f"Item Level: {ilvl}")
    if item.get("corrupted"):
        lines.append("Corrupted")

    enchant_mods = _clean_mod_list(item.get("enchantMods"))
    implicit_mods = _clean_mod_list(item.get("implicitMods"))
    fractured_mods = _clean_mod_list(item.get("fracturedMods"))
    explicit_mods = _clean_mod_list(item.get("explicitMods"))
    crafted_mods = _clean_mod_list(item.get("craftedMods"))
    rune_mods = _clean_mod_list(item.get("runeMods"))

    implicits = enchant_mods + implicit_mods
    lines.append(f"Implicits: {len(implicits)}")
    lines.extend(implicits)
    lines.extend(f"{{fractured}}{m}" for m in fractured_mods)
    lines.extend(explicit_mods)
    lines.extend(f"{{crafted}}{m}" for m in crafted_mods)
    lines.extend(rune_mods)

    return "\n".join(lines)


def extract_listing_summary(
    raw_entry: dict[str, Any], *, query_id: str, league: str
) -> dict[str, Any]:
    """Extract display metadata (price, seller, whisper, mods, trade URL) from a fetched listing."""
    item = raw_entry.get("item") if isinstance(raw_entry.get("item"), dict) else {}
    listing = raw_entry.get("listing") if isinstance(raw_entry.get("listing"), dict) else {}
    price = listing.get("price") if isinstance(listing.get("price"), dict) else {}
    account = listing.get("account") if isinstance(listing.get("account"), dict) else {}

    amount = price.get("amount")
    currency = str(price.get("currency") or "").strip()
    price_text = f"{amount} {currency}".strip() if amount is not None and currency else "Price unlisted"

    seller = str(account.get("lastCharacterName") or account.get("name") or "").strip()
    whisper = str(listing.get("whisper") or "").strip()
    name = str(item.get("name") or "").strip()
    base_type = str(item.get("baseType") or item.get("typeLine") or "").strip()
    rarity = str(item.get("rarity") or "").strip().upper() or _FRAME_TYPE_RARITY.get(
        int(item.get("frameType") or 2), "RARE"
    )

    mods = (
        _clean_mod_list(item.get("enchantMods"))
        + _clean_mod_list(item.get("implicitMods"))
        + _clean_mod_list(item.get("fracturedMods"))
        + _clean_mod_list(item.get("explicitMods"))
        + _clean_mod_list(item.get("craftedMods"))
        + _clean_mod_list(item.get("runeMods"))
    )

    trade_url = (
        f"{TRADE_SITE}/trade2/search/poe2/{quote(league)}/{quote(query_id)}"
        if query_id and league
        else None
    )
    return {
        "id": str(raw_entry.get("id") or ""),
        "name": name or base_type or "Unknown Item",
        "base_type": base_type,
        "rarity": rarity,
        "icon": str(item.get("icon") or "") or None,
        "corrupted": bool(item.get("corrupted", False)),
        "ilvl": int(item.get("ilvl") or 0) or None,
        "price": {"amount": amount, "currency": currency, "text": price_text},
        "seller": seller,
        "whisper": whisper,
        "mods": mods,
        "trade_url": trade_url,
    }


def evaluate_listing_in_pob(
    build_xml: str, slot: str, raw_entry: dict[str, Any], engine: Any
) -> dict[str, Any] | None:
    """Run one fetched trade listing through headless PoB2 and return its delta summary."""
    pob_text = listing_to_pob_text(raw_entry)
    result = engine.compare_item(build_xml, pob_text)
    if not result or not result.get("slots"):
        return None
    entries = result["slots"]
    picked = next(
        (e for e in entries if str(e.get("slot") or "").lower().startswith(slot.lower())),
        entries[0],
    )
    return _slot_row(result, picked)


def _rank_key(item: dict[str, Any], focus: str) -> tuple[Any, ...]:
    dps = float(item.get("dps_pct") or 0.0)
    ehp = float(item.get("ehp_pct") or 0.0)
    # Keep items that don't break attribute requirements ahead of ones that do on ties
    no_attr_break = 0 if item.get("attributes_short") else 1
    if focus == "offense":
        return (no_attr_break, round(dps, 2), round(ehp, 2))
    if focus == "defence":
        return (no_attr_break, round(ehp, 2), round(dps, 2))
    return (no_attr_break, round(dps + ehp, 2), round(dps, 2))


async def rank_live_listings(
    build_xml: str,
    slot: str,
    focus: str,
    max_price: float,
    currency: str,
    engine: Any,
    *,
    league: str | None = None,
    max_level: int | None = None,
    max_listings: int = 8,
) -> dict[str, Any]:
    """Fetch live trade listings for a PoB2-weighted preset and rank the best ones in PoB2."""
    slot_name = pob_slot(slot)
    if not slot_name:
        return {"ok": False, "error": "unsupported_slot", "message": _REASONS["unsupported_slot"]}

    filters, code = await asyncio.to_thread(_weigh, build_xml, slot_name, max_level)
    if not filters:
        return {
            "ok": False,
            "error": code or "engine_error",
            "message": _REASONS.get(code, _REASONS["engine_error"]),
        }

    all_mods = [m for m in filters["weighted_sum"]["mods"] if "Legacy of" not in m.get("text", "")]
    if not all_mods:
        all_mods = list(filters["weighted_sum"]["mods"])

    offense_mods = [m for m in all_mods if _classify_mod_focus(m.get("text", "")) == "offense"]
    defence_mods = [m for m in all_mods if _classify_mod_focus(m.get("text", "")) == "defence"]
    if len(offense_mods) < 3:
        offense_mods = offense_mods + [m for m in all_mods if m not in offense_mods]
    if len(defence_mods) < 3:
        defence_mods = defence_mods + [m for m in all_mods if m not in defence_mods]

    norm_focus = focus if focus in ("balanced", "offense", "defence") else "balanced"
    if norm_focus == "offense":
        preset = _make_focus_preset(filters, "offense", "Max DPS Focus", "offense", offense_mods)
    elif norm_focus == "defence":
        preset = _make_focus_preset(filters, "defence", "Defence & Resists", "defence", defence_mods)
    else:
        preset = _make_focus_preset(filters, "balanced", "Balanced Upgrade", "balanced", all_mods)

    spec: dict[str, Any] = {
        **preset["filters"],
        "category": filters["category"],
        "max_price": max_price,
        "currency": currency.lower(),
    }
    if league:
        spec["league"] = league
    if max_level:
        spec["max_level"] = max_level

    fetched = await fetch_trade_listings(spec, max_listings=max_listings)
    if not fetched.get("ok"):
        return fetched

    raw_listings = list(fetched.get("listings") or [])
    query_id = str(fetched.get("query_id") or "")
    resolved_league = str(fetched.get("league") or league or "")

    def _eval_batch() -> list[dict[str, Any]]:
        ranked_rows: list[dict[str, Any]] = []
        for entry in raw_listings:
            summary = extract_listing_summary(entry, query_id=query_id, league=resolved_league)
            eval_row = evaluate_listing_in_pob(build_xml, slot_name, entry, engine)
            if not eval_row:
                continue
            ranked_rows.append(
                {
                    **summary,
                    "verdict": eval_row.get("verdict"),
                    "dps_before": eval_row.get("dps_before"),
                    "dps_after": eval_row.get("dps_after"),
                    "dps_pct": eval_row.get("dps_pct"),
                    "ehp_before": eval_row.get("ehp_before"),
                    "ehp_after": eval_row.get("ehp_after"),
                    "ehp_pct": eval_row.get("ehp_pct"),
                    "attributes_short": eval_row.get("attributes_short"),
                    "changes": eval_row.get("changes") or {},
                }
            )
        return ranked_rows

    ranked = await asyncio.to_thread(_eval_batch)
    ranked.sort(key=lambda row: _rank_key(row, norm_focus), reverse=True)

    return {
        "ok": True,
        "slot": slot_name,
        "focus": norm_focus,
        "league": resolved_league,
        "url": fetched.get("url"),
        "total": fetched.get("total", len(raw_listings)),
        "fetched_count": len(raw_listings),
        "evaluated_count": len(ranked),
        "disclosure": fetched.get("disclosure"),
        "warnings": fetched.get("warnings") or [],
        "ranked": ranked[:5],
    }
