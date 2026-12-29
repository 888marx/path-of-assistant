"""Fetch live PoE 2 trade listings and rank them by exact headless PoB2 DPS/EHP gain.

Supports:
- Exact PoE 2 per-slot craftability rules (quality currency, max Artificer sockets, runes, catalysts, anoints)
- Virtual optimization pass (max 20% quality, max sockets, deficit-first auto-runes, carry-over amulet anoint)
- Corrupted / Mirrored item locks (no virtual edits applied)
- Multi-slot Virtual Loadout staging (equipping staged items in memory before evaluating other slots)
- Partner Deficit Fix via `required_stats`
- Direct single-seller trade links
"""

from __future__ import annotations

import asyncio
import functools
import json
import re
from typing import Any
from urllib.parse import quote

from app.item_compare import POB_TO_PAPERDOLL_ALL_SETS
from app.item_trial import _slot_row, worn_items
from app.item_upgrades import find_upgrades
from app.tools.trade import TRADE_SITE
from app.tools.trade_price import fetch_trade_listings
from app.weighted_trade import (
    _REASONS,
    _classify_mod_focus,
    _weigh,
    pob_slot,
)

_POE2_MARKUP_RE = re.compile(r"\[(?:[^|\]]*\|)?([^\]]+)\]")
_ALLOCATES_RE = re.compile(r"^Allocates\s+(.+)$", re.IGNORECASE | re.MULTILINE)
_QUALITY_LINE_RE = re.compile(r"^Quality:\s*\+?\d+%", re.MULTILINE)
_SOCKETS_LINE_RE = re.compile(r"^Sockets:\s*.*$", re.MULTILINE)

_FRAME_TYPE_RARITY = {
    0: "NORMAL",
    1: "MAGIC",
    2: "RARE",
    3: "UNIQUE",
    9: "RELIC",
}

_WEAPON_CATEGORY_TOKENS = (
    "weapon", "bow", "crossbow", "staff", "wand", "sceptre",
    "sword", "axe", "mace", "claw", "dagger", "spear", "flail", "quarterstaff",
)

_RESIST_CHANGE_KEYS = (
    "FireResist", "ColdResist", "LightningResist", "ChaosResist",
    "fire_res", "cold_res", "lightning_res", "chaos_res",
)

_GOAL_MOD_KEYWORDS = (
    "spirit", "chaos resistance", "fire resistance", "cold resistance", "lightning resistance",
    "movement speed", "attack speed", "cast speed", "critical", "crit", "projectile",
    "energy shield", "evasion", "armour", "life", "mana", "deflection", "strength",
    "dexterity", "intelligence", "attributes", "poison", "bleed", "ignite", "freeze",
)

# Virtual rune presets (PoE 2 mod text + display name + ninja lookup name)
_DEFICIT_RUNES: tuple[tuple[tuple[str, ...], str, str, str], ...] = (
    (("FireResist", "fire_res"), "Desert Rune", "+12% to Fire Resistance", "Desert Rune"),
    (("ColdResist", "cold_res"), "Glacial Rune", "+12% to Cold Resistance", "Glacial Rune"),
    (("LightningResist", "lightning_res"), "Storm Rune", "+12% to Lightning Resistance", "Storm Rune"),
    (("ChaosResist", "chaos_res"), "Soul Core of Tacati", "+7% to Chaos Resistance", "Soul Core of Tacati"),
)

_GENERIC_RUNE_SUBSTRINGS = (
    "+12% to fire resistance",
    "+12% to cold resistance",
    "+12% to lightning resistance",
    "+7% to chaos resistance",
    "+25 to maximum life",
    "14% increased armour, evasion and energy shield",
    "16% increased physical damage",
)

_SPECIAL_RUNE_KEYWORDS = (
    "bonded:",
    "reduced effect of curses",
    "additional arrow",
    "poisons at the same time",
    "additional crafted modifier",
)

# One-shot handoff store from AI chat tool -> Gear Compare tab (matches passive_respec.py)
_compare_plans: dict[str, dict[str, Any]] = {}


def _clean_rune_line(line: str) -> str:
    cleaned = re.sub(r"\{[^}]*\}", "", line).strip()
    cleaned = re.sub(r"\s*\((?:rune|r[uü]n)\)\s*$", "", cleaned, flags=re.IGNORECASE).strip()
    return cleaned


def _current_slot_special_runes(build_xml: str, slot_name: str) -> list[str]:
    """Read non-generic socketed runes (e.g. Craiceann's Rune of Warding) from the worn item in ``slot_name``."""
    try:
        items = worn_items(build_xml)
        raw = items.get(slot_name) or ""
    except Exception:
        return []
    out: list[str] = []
    seen: set[str] = set()
    for line in raw.splitlines():
        low = line.lower()
        is_rune_line = "{rune}" in low or "(rune)" in low or "(rün)" in low
        is_special = any(kw in low for kw in _SPECIAL_RUNE_KEYWORDS)
        if not (is_rune_line or is_special):
            continue
        cleaned = _clean_rune_line(line)
        clow = cleaned.lower()
        if not cleaned or clow in seen:
            continue
        if any(g in clow for g in _GENERIC_RUNE_SUBSTRINGS) and not is_special:
            continue
        if is_rune_line or is_special:
            seen.add(clow)
            out.append(cleaned)
    return out


def normalize_compare_plan(plan: dict[str, Any]) -> dict[str, Any]:
    """Normalize an AI-pushed multi-slot Gear Compare plan."""
    title = str(plan.get("title") or "AI Upgrade Plan").strip()[:120]
    goal_context = str(plan.get("goal_context") or "").strip()[:800]
    currency = str(plan.get("currency") or "divine").strip().lower()
    if currency not in ("divine", "exalted", "chaos"):
        currency = "divine"
    focus = str(plan.get("focus") or "balanced").strip().lower()
    if focus not in ("balanced", "offense", "defence"):
        focus = "balanced"
    try:
        total_budget = max(1.0, float(plan.get("total_budget") or 10.0))
    except (TypeError, ValueError):
        total_budget = 10.0

    norm_slots: list[dict[str, Any]] = []
    seen_pob: set[str] = set()
    for raw in plan.get("slots") or []:
        if not isinstance(raw, dict):
            continue
        pob_name = pob_slot(str(raw.get("slot") or ""))
        if not pob_name or pob_name in seen_pob:
            continue
        paperdoll = POB_TO_PAPERDOLL_ALL_SETS.get(pob_name)
        if not paperdoll:
            continue
        seen_pob.add(pob_name)
        slot_cur = str(raw.get("currency") or currency).strip().lower()
        if slot_cur not in ("divine", "exalted", "chaos"):
            slot_cur = currency
        slot_focus_raw = str(raw.get("focus") or "").strip().lower()
        slot_focus = slot_focus_raw if slot_focus_raw in ("balanced", "offense", "defence") else None
        try:
            budget = max(0.0, float(raw.get("budget") or 0.0))
        except (TypeError, ValueError):
            budget = 0.0

        def _opt_pos_int(val: Any) -> int | None:
            try:
                num = int(val)
                return num if num > 0 else None
            except (TypeError, ValueError):
                return None

        req_stats = [str(s).strip() for s in (raw.get("required_stats") or []) if str(s).strip()]
        pref_mods = [str(s).strip() for s in (raw.get("preferred_mods") or []) if str(s).strip()]
        base_type = str(raw.get("base_type") or "").strip() or None
        note = str(raw.get("note") or "").strip()[:300]

        norm_slots.append(
            {
                "slot": pob_name,
                "paperdoll_slot": paperdoll,
                "budget": round(budget, 2),
                "currency": slot_cur,
                "focus": slot_focus,
                "base_type": base_type,
                "min_evasion": _opt_pos_int(raw.get("min_evasion")),
                "min_energy_shield": _opt_pos_int(raw.get("min_energy_shield")),
                "min_armour": _opt_pos_int(raw.get("min_armour")),
                "required_stats": req_stats,
                "preferred_mods": pref_mods,
                "note": note,
            }
        )

    return {
        "title": title,
        "goal_context": goal_context,
        "total_budget": round(total_budget, 2),
        "currency": currency,
        "focus": focus,
        "slots": norm_slots,
    }


def store_compare_plan(session_id: str, plan: dict[str, Any]) -> dict[str, Any]:
    normalized = normalize_compare_plan(plan)
    if session_id:
        _compare_plans[session_id] = normalized
    return normalized


def take_compare_plan(session_id: str | None) -> dict[str, Any] | None:
    return _compare_plans.pop(session_id or "", None)


def _strip_poe2_markup(text: str) -> str:
    return _POE2_MARKUP_RE.sub(r"\1", text).strip()


def _clean_mod_list(raw: Any) -> list[str]:
    if not isinstance(raw, list):
        return []
    out: list[str] = []
    for entry in raw:
        text: str | None = None
        if isinstance(entry, str):
            text = entry
        elif isinstance(entry, dict):
            raw_desc = entry.get("description") or entry.get("text")
            if isinstance(raw_desc, str):
                text = raw_desc
        if not text:
            continue
        for part in text.splitlines():
            line = _strip_poe2_markup(part)
            if line:
                out.append(line)
    return out


def _extract_quality_int(item: dict[str, Any]) -> int | None:
    for prop in item.get("properties") or []:
        if not isinstance(prop, dict):
            continue
        prop_name = _strip_poe2_markup(str(prop.get("name") or "")).lower()
        if prop_name == "quality":
            vals = prop.get("values") or []
            if vals and isinstance(vals[0], list) and vals[0]:
                raw = str(vals[0][0]).strip().lstrip("+").rstrip("%")
                if raw.isdigit():
                    return int(raw)
    return None


def _extract_quality(item: dict[str, Any]) -> str | None:
    q = _extract_quality_int(item)
    return str(q) if q is not None else None


def _extract_socket_count(item: dict[str, Any]) -> int:
    sockets = item.get("sockets")
    if isinstance(sockets, list):
        return len(sockets)
    if isinstance(sockets, int) and sockets >= 0:
        return sockets
    return 0


def _is_weapon_category(category: str | None, slot_name: str = "") -> bool:
    if slot_name == "Weapon 1":
        return True
    lower = (category or "").strip().lower()
    if not lower or "quiver" in lower or "shield" in lower or "focus" in lower:
        return False
    return any(tok in lower for tok in _WEAPON_CATEGORY_TOKENS)


def slot_craft_rules(
    slot_name: str,
    base_type: str = "",
    category: str = "",
    *,
    corrupted: bool = False,
    mirrored: bool = False,
) -> dict[str, Any]:
    """Return exact PoE 2 virtual craftability rules for a gear slot/item."""
    lower_slot = (slot_name or "").strip().lower()
    hint = f"{category} {base_type}".strip().lower()

    can_quality = False
    quality_currency: str | None = None
    max_craft_sockets = 0
    can_runes = False
    can_catalyst = False
    can_anoint = False

    if lower_slot == "amulet" or "amulet" in hint:
        can_catalyst = True
        can_anoint = True
    elif lower_slot in ("ring 1", "ring 2", "leftring", "rightring") or "ring" in hint:
        can_catalyst = True
    elif lower_slot == "belt" or "belt" in hint or "quiver" in hint:
        pass
    elif lower_slot in ("body armour", "body") or "body" in hint:
        can_quality = True
        quality_currency = "Armourer's Scrap"
        max_craft_sockets = 2
        can_runes = True
    elif lower_slot in ("helmet", "gloves", "boots"):
        can_quality = True
        quality_currency = "Armourer's Scrap"
        max_craft_sockets = 1
        can_runes = True
    elif any(tok in hint for tok in ("shield", "buckler", "focus", "targe", "crestshield")):
        can_quality = True
        quality_currency = "Armourer's Scrap"
        max_craft_sockets = 1
        can_runes = True
    elif any(tok in hint for tok in ("wand", "sceptre")):
        can_quality = True
        quality_currency = "Arcanist's Etcher"
        max_craft_sockets = 1
        can_runes = True
    elif "quarterstaff" in hint:
        can_quality = True
        quality_currency = "Blacksmith's Whetstone"
        max_craft_sockets = 2
        can_runes = True
    elif "staff" in hint:
        can_quality = True
        quality_currency = "Arcanist's Etcher"
        max_craft_sockets = 2
        can_runes = True
    elif any(tok in hint for tok in ("bow", "crossbow", "spear", "twosword", "twoaxe", "twomace", "two-handed", "two hand", "great")):
        can_quality = True
        quality_currency = "Blacksmith's Whetstone"
        max_craft_sockets = 2
        can_runes = True
    elif lower_slot == "weapon 1" or any(tok in hint for tok in ("sword", "axe", "mace", "claw", "dagger", "flail")):
        can_quality = True
        quality_currency = "Blacksmith's Whetstone"
        max_craft_sockets = 1
        can_runes = True
    elif lower_slot == "weapon 2":
        # Default Weapon 2 with unknown base (could be quiver, focus, shield, or 1H weapon)
        pass

    locked = bool(corrupted or mirrored)
    lock_reason = "Mirrored" if mirrored else ("Corrupted" if corrupted else None)
    if locked:
        return {
            "can_quality": False,
            "quality_currency": quality_currency,
            "max_craft_sockets": 0,
            "can_runes": False,
            "can_catalyst": False,
            "can_anoint": False,
            "locked": True,
            "lock_reason": lock_reason,
            # Keep base capabilities for displaying listed sockets/quality cleanly
            "slot_supports_quality": can_quality,
            "slot_max_sockets": max_craft_sockets,
        }

    return {
        "can_quality": can_quality,
        "quality_currency": quality_currency,
        "max_craft_sockets": max_craft_sockets,
        "can_runes": can_runes,
        "can_catalyst": can_catalyst,
        "can_anoint": can_anoint,
        "locked": False,
        "lock_reason": None,
        "slot_supports_quality": can_quality,
        "slot_max_sockets": max_craft_sockets,
    }


def _cached_rune_price_div(rune_name: str) -> float:
    """Read live rune/soul core price in divines from poe.ninja memory/disk cache without network calls."""
    target = rune_name.strip().lower()
    if not target:
        return 0.0
    try:
        from app import poe_ninja

        for (_slug, cat), (_ts, payload) in list(poe_ninja._overview_cache.items()):
            if cat not in ("runes", "soulcores"):
                continue
            for it in (payload or {}).get("items") or []:
                if str(it.get("name") or "").strip().lower() == target:
                    return float(it.get("divine_value") or 0.0)
        disk = poe_ninja._read_disk_cache()
        for key, payload in disk.items():
            if not (key.endswith("::runes") or key.endswith("::soulcores")):
                continue
            if not isinstance(payload, dict):
                continue
            for it in payload.get("items") or []:
                if str(it.get("name") or "").strip().lower() == target:
                    return float(it.get("divine_value") or 0.0)
    except Exception:
        return 0.0
    return 0.0


def _current_amulet_anoint(build_xml: str) -> str | None:
    try:
        items = worn_items(build_xml)
        ammy = items.get("Amulet") or ""
        m = _ALLOCATES_RE.search(ammy)
        if m:
            return m.group(1).strip()
    except Exception:
        return None
    return None


def listing_to_pob_text(
    raw_entry: dict[str, Any],
    *,
    override_quality: int | None = None,
    override_sockets: int | None = None,
    override_rune_mods: list[str] | None = None,
    add_anoint: str | None = None,
) -> str:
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

    quality = str(override_quality) if override_quality is not None else _extract_quality(item)
    if quality:
        lines.append(f"Quality: +{quality}%")
    if override_sockets is not None and override_sockets > 0:
        lines.append("Sockets: " + " ".join(["S"] * override_sockets))
    elif _extract_socket_count(item) > 0:
        lines.append("Sockets: " + " ".join(["S"] * _extract_socket_count(item)))
    ilvl = item.get("ilvl")
    if isinstance(ilvl, int) and ilvl > 0:
        lines.append(f"Item Level: {ilvl}")
    if item.get("corrupted"):
        lines.append("Corrupted")
    if item.get("mirrored"):
        lines.append("Mirrored")

    enchant_mods = _clean_mod_list(item.get("enchantMods"))
    implicit_mods = _clean_mod_list(item.get("implicitMods"))
    fractured_mods = _clean_mod_list(item.get("fracturedMods"))
    explicit_mods = _clean_mod_list(item.get("explicitMods"))
    desecrated_mods = _clean_mod_list(item.get("desecratedMods"))
    crafted_mods = _clean_mod_list(item.get("craftedMods"))
    rune_mods = (
        list(override_rune_mods)
        if override_rune_mods is not None
        else _clean_mod_list(item.get("runeMods"))
    )

    if add_anoint and not any(m.lower().startswith("allocates ") for m in enchant_mods + implicit_mods):
        enchant_mods = enchant_mods + [f"Allocates {add_anoint}"]

    implicits = enchant_mods + implicit_mods
    lines.append(f"Implicits: {len(implicits)}")
    lines.extend(implicits)
    lines.extend(f"{{fractured}}{m}" for m in fractured_mods)
    lines.extend(explicit_mods)
    lines.extend(desecrated_mods)
    lines.extend(f"{{crafted}}{m}" for m in crafted_mods)
    lines.extend(rune_mods)

    return "\n".join(lines)


def _build_single_listing_url(
    *,
    league: str,
    account_name: str,
    base_type: str,
    name: str,
    rarity: str,
    amount: Any,
    currency: str,
) -> str | None:
    if not league or not account_name:
        return None
    trade_filters: dict[str, Any] = {
        "account": {"input": account_name},
    }
    if amount is not None and currency:
        trade_filters["price"] = {"min": amount, "max": amount, "option": currency}
    query: dict[str, Any] = {
        "status": {"option": "any"},
        "filters": {"trade_filters": {"filters": trade_filters}},
    }
    if base_type:
        query["type"] = base_type
    if rarity == "UNIQUE" and name:
        query["name"] = name
    payload = {"query": query, "sort": {"price": "asc"}}
    return (
        f"{TRADE_SITE}/trade2/search/poe2/{quote(league, safe='')}"
        f"?q={quote(json.dumps(payload, separators=(',', ':'), ensure_ascii=False))}"
    )


def extract_listing_summary(
    raw_entry: dict[str, Any], *, query_id: str, league: str, slot_name: str = ""
) -> dict[str, Any]:
    """Extract display metadata (price, seller, whisper, mods, quality, sockets, direct trade URL)."""
    item = raw_entry.get("item") if isinstance(raw_entry.get("item"), dict) else {}
    listing = raw_entry.get("listing") if isinstance(raw_entry.get("listing"), dict) else {}
    price = listing.get("price") if isinstance(listing.get("price"), dict) else {}
    account = listing.get("account") if isinstance(listing.get("account"), dict) else {}

    amount = price.get("amount")
    currency = str(price.get("currency") or "").strip()
    price_text = f"{amount} {currency}".strip() if amount is not None and currency else "Price unlisted"

    account_name = str(account.get("name") or "").strip()
    seller = str(account.get("lastCharacterName") or account_name).strip()
    whisper = str(listing.get("whisper") or "").strip()
    name = str(item.get("name") or "").strip()
    base_type = str(item.get("baseType") or item.get("typeLine") or "").strip()
    rarity = str(item.get("rarity") or "").strip().upper() or _FRAME_TYPE_RARITY.get(
        int(item.get("frameType") or 2), "RARE"
    )
    corrupted = bool(item.get("corrupted", False))
    mirrored = bool(item.get("mirrored", False))
    quality = _extract_quality_int(item)
    sockets = _extract_socket_count(item)

    mods = (
        _clean_mod_list(item.get("enchantMods"))
        + _clean_mod_list(item.get("implicitMods"))
        + _clean_mod_list(item.get("fracturedMods"))
        + _clean_mod_list(item.get("explicitMods"))
        + _clean_mod_list(item.get("desecratedMods"))
        + _clean_mod_list(item.get("craftedMods"))
        + _clean_mod_list(item.get("runeMods"))
    )

    trade_url = _build_single_listing_url(
        league=league,
        account_name=account_name,
        base_type=base_type,
        name=name,
        rarity=rarity,
        amount=amount,
        currency=currency,
    ) or (
        f"{TRADE_SITE}/trade2/search/poe2/{quote(league)}/{quote(query_id)}"
        if query_id and league
        else None
    )
    craft_rules = slot_craft_rules(slot_name, base_type=base_type, corrupted=corrupted, mirrored=mirrored)
    return {
        "id": str(raw_entry.get("id") or ""),
        "name": name or base_type or "Unknown Item",
        "base_type": base_type,
        "rarity": rarity,
        "icon": str(item.get("icon") or "") or None,
        "corrupted": corrupted,
        "mirrored": mirrored,
        "quality": quality,
        "sockets": sockets,
        "ilvl": int(item.get("ilvl") or 0) or None,
        "price": {"amount": amount, "currency": currency, "text": price_text},
        "seller": seller,
        "whisper": whisper,
        "mods": mods,
        "trade_url": trade_url,
        "craft_rules": craft_rules,
    }


def evaluate_listing_in_pob(
    build_xml: str,
    slot: str,
    raw_entry: dict[str, Any],
    engine: Any,
    *,
    pob_text_override: str | None = None,
) -> dict[str, Any] | None:
    """Run one fetched trade listing through headless PoB2 and return its delta summary."""
    pob_text = pob_text_override if pob_text_override is not None else listing_to_pob_text(raw_entry)
    result = engine.compare_item(build_xml, pob_text)
    if not result or not result.get("slots"):
        return None
    entries = result["slots"]
    picked = next(
        (e for e in entries if str(e.get("slot") or "").lower().startswith(slot.lower())),
        entries[0],
    )
    return _slot_row(result, picked)


def _choose_virtual_runes(
    slot_name: str,
    effective_sockets: int,
    raw_eval: dict[str, Any],
    focus: str,
    *,
    carry_runes: list[str] | None = None,
) -> tuple[list[str], list[str], float]:
    """Pick virtual runes: carry over special equipped runes first, then deficit resists, then generic."""
    if effective_sockets <= 0:
        return [], [], 0.0

    names: list[str] = []
    mod_lines: list[str] = []
    purchased_names: list[str] = []
    changes = raw_eval.get("changes") or {}
    is_weapon = slot_name == "Weapon 1"

    # Pass 0: Carry over special equipped runes (e.g. Craiceann's Rune of Warding)
    for mod_line in carry_runes or []:
        if len(names) >= effective_sockets:
            break
        names.append(f"Carried Rune: {mod_line}")
        mod_lines.append(mod_line)

    # Pass 1: Cover resistance deficits on armour / non-weapon slots first
    if not is_weapon and isinstance(changes, dict):
        for keys, r_name, r_mod, _ in _DEFICIT_RUNES:
            if len(names) >= effective_sockets:
                break
            drop = min((float(changes.get(k) or 0.0) for k in keys), default=0.0)
            if drop < -1.0:
                names.append(r_name)
                mod_lines.append(r_mod)
                purchased_names.append(r_name)

    # Pass 2: Fill remaining sockets with strongest generic rune for the slot & priority
    while len(names) < effective_sockets:
        if is_weapon:
            names.append("Greater Iron Rune")
            mod_lines.append("16% increased Physical Damage")
            purchased_names.append("Greater Iron Rune")
        elif focus == "defence":
            names.append("Iron Rune")
            mod_lines.append("14% increased Armour, Evasion and Energy Shield")
            purchased_names.append("Iron Rune")
        else:
            names.append("Body Rune")
            mod_lines.append("+25 to maximum Life")
            purchased_names.append("Body Rune")

    cost_div = round(sum(_cached_rune_price_div(n) for n in purchased_names), 2)
    return names, mod_lines, cost_div


def _apply_virtual_optimizations(
    build_xml: str,
    raw_entry: dict[str, Any],
    raw_eval: dict[str, Any],
    slot_name: str,
    focus: str,
    rules: dict[str, Any],
    current_anoint: str | None,
    engine: Any,
    *,
    carry_runes: list[str] | None = None,
    goal: dict[str, Any] | None = None,
    assume_max_quality: bool = True,
    assume_max_sockets: bool = True,
    assume_auto_runes: bool = True,
) -> tuple[dict[str, Any], str, dict[str, Any]]:
    """Apply legal PoE 2 virtual upgrades (quality, sockets, runes, carry-over anoint) and re-sim once."""
    item = raw_entry.get("item") if isinstance(raw_entry.get("item"), dict) else {}
    listed_q = _extract_quality_int(item)
    listed_s = _extract_socket_count(item)
    listed_rune_mods = _clean_mod_list(item.get("runeMods"))

    override_q: int | None = None
    override_s: int | None = None
    override_rune_mods: list[str] | None = None
    runes_added: list[str] = []
    rune_cost_div = 0.0
    anoint_added: str | None = None
    applied_labels: list[str] = []

    if not rules.get("locked"):
        if assume_max_quality and rules.get("can_quality") and (listed_q or 0) < 20:
            override_q = 20
            applied_labels.append("20% Quality")

        if rules.get("can_anoint") and current_anoint:
            existing_ench = _clean_mod_list(item.get("enchantMods")) + _clean_mod_list(item.get("implicitMods"))
            if not any(m.lower().startswith("allocates ") for m in existing_ench):
                anoint_added = current_anoint
                applied_labels.append(f"Anoint ({current_anoint})")

        if rules.get("can_runes") and assume_auto_runes:
            eff_s = max(listed_s, int(rules.get("max_craft_sockets") or 0)) if assume_max_sockets else listed_s
            if eff_s > 0:
                if eff_s > listed_s:
                    override_s = eff_s
                runes_added, override_rune_mods, rune_cost_div = _choose_virtual_runes(
                    slot_name, eff_s, raw_eval, focus, carry_runes=carry_runes
                )
                if runes_added:
                    applied_labels.append("Runes")

    final_pob_text = listing_to_pob_text(
        raw_entry,
        override_quality=override_q,
        override_sockets=override_s,
        override_rune_mods=override_rune_mods,
        add_anoint=anoint_added,
    )

    final_eval = raw_eval
    if applied_labels:
        resimmed = evaluate_listing_in_pob(
            build_xml, slot_name, raw_entry, engine, pob_text_override=final_pob_text
        )
        if resimmed:
            final_eval = resimmed

    # Never overwrite a listing's own socketed runes with strictly worse virtual runes
    if listed_rune_mods and override_rune_mods is not None:
        keep_text = listing_to_pob_text(
            raw_entry,
            override_quality=override_q,
            override_sockets=listed_s if listed_s > 0 else None,
            override_rune_mods=None,
            add_anoint=anoint_added,
        )
        keep_eval = (
            evaluate_listing_in_pob(build_xml, slot_name, raw_entry, engine, pob_text_override=keep_text)
            if (override_q is not None or anoint_added)
            else raw_eval
        )
        if keep_eval and _rank_key(final_eval, focus, goal) < _rank_key(keep_eval, focus, goal):
            final_eval = keep_eval
            final_pob_text = keep_text
            runes_added = []
            rune_cost_div = 0.0
            override_s = None
            applied_labels = [lbl for lbl in applied_labels if lbl != "Runes"]

    edits = {
        "quality_from": listed_q,
        "quality_to": override_q if override_q is not None else listed_q,
        "sockets_from": listed_s,
        "sockets_to": override_s if override_s is not None else listed_s,
        "runes_added": runes_added,
        "rune_cost_div": rune_cost_div,
        "anoint_added": anoint_added,
        "applied_labels": applied_labels,
    }
    return final_eval, final_pob_text, edits


def _parse_goal_context(goal_context: str | None) -> dict[str, Any]:
    raw_text = (goal_context or "").strip().lower()
    if not raw_text:
        return {
            "keep_res": False,
            "keep_dps": False,
            "prefer_offense": False,
            "prefer_defence": False,
            "wants_evasion": False,
            "wants_deflection": False,
            "wants_es": False,
            "wants_life": False,
            "wants_armour": False,
            "wants_spirit": False,
            "wants_speed": False,
            "wants_crit": False,
            "keywords": [],
        }

    # Normalize common synonyms/typos (e.g. "flection" -> "deflection", "armor" -> "armour")
    text = f" {raw_text} "
    text = re.sub(r"\bflection\b", "deflection", text)
    text = re.sub(r"\bdeflect\b", "deflection", text)
    text = re.sub(r"\bevade\b", "evasion", text)
    text = re.sub(r"\barmor\b", "armour", text)
    text = text.replace(" es ", " energy shield ")
    text = re.sub(r"\bdots?\b", "poison", text)

    keep_res = any(k in text for k in ("keep res", "cap res", "capped", "resist", "ele res", "chaos res"))
    wants_evasion = "evasion" in text
    wants_deflection = "deflection" in text
    wants_es = "energy shield" in text
    wants_life = bool(re.search(r"\b(life|hp)\b", text))
    wants_armour = "armour" in text
    wants_spirit = "spirit" in text
    wants_speed = any(k in text for k in ("movement speed", "move speed", "faster", "zoom"))
    wants_crit = "crit" in text
    prefer_defence = any(
        k in text
        for k in (
            "tank", "survive", "ehp", "defen", "hardcore", "no die", "stop dying",
            "evasion", "deflection", "energy shield", "armour", "block", "more life", "more hp",
        )
    )
    has_maintain = any(k in text for k in ("maintain", "keep", "without losing", "dont lose", "don't lose"))
    has_dmg_term = any(k in text for k in ("dps", "damage", "poison"))
    keep_dps = has_maintain and has_dmg_term
    explicit_offense = bool(
        re.search(r"\b(more dps|max dps|boss dps|more damage|higher dps|burst|kill speed)\b", text)
    )
    prefer_offense = explicit_offense or (has_dmg_term and not keep_dps and not prefer_defence)

    keywords = [kw for kw in _GOAL_MOD_KEYWORDS if kw in text]
    return {
        "keep_res": keep_res,
        "keep_dps": keep_dps,
        "prefer_offense": prefer_offense,
        "prefer_defence": prefer_defence,
        "wants_evasion": wants_evasion,
        "wants_deflection": wants_deflection,
        "wants_es": wants_es,
        "wants_life": wants_life,
        "wants_armour": wants_armour,
        "wants_spirit": wants_spirit,
        "wants_speed": wants_speed,
        "wants_crit": wants_crit,
        "keywords": keywords,
    }


def _res_penalty(item: dict[str, Any]) -> int:
    changes = item.get("changes") or {}
    if not isinstance(changes, dict):
        return 0
    for k in _RESIST_CHANGE_KEYS:
        val = changes.get(k)
        if isinstance(val, (int, float)) and val < -1:
            return 0
    return 1


def _rank_key(item: dict[str, Any], focus: str, goal: dict[str, Any] | None = None) -> tuple[Any, ...]:
    dps = float(item.get("dps_pct") or 0.0)
    ehp = float(item.get("ehp_pct") or 0.0)
    changes = item.get("changes") or {}
    eva_delta = float(changes.get("evasion") or 0.0) if isinstance(changes, dict) else 0.0
    deflect_delta = float(changes.get("deflect_chance") or 0.0) if isinstance(changes, dict) else 0.0
    no_attr_break = 0 if item.get("attributes_short") else 1
    res_ok = _res_penalty(item) if (goal and goal.get("keep_res")) else 1
    dps_ok = 0 if (goal and goal.get("keep_dps") and dps < -5.0) else 1

    effective_focus = focus
    if goal and focus == "balanced":
        if goal.get("prefer_defence") and not goal.get("prefer_offense"):
            effective_focus = "defence"
        elif goal.get("prefer_offense") and not goal.get("prefer_defence"):
            effective_focus = "offense"

    if effective_focus == "offense":
        return (round(dps, 2), res_ok, no_attr_break, round(ehp, 2))
    if effective_focus == "defence":
        bonus = 0.0
        if goal:
            if goal.get("wants_evasion"):
                bonus += eva_delta / 400.0
            if goal.get("wants_deflection"):
                bonus += deflect_delta * 1.5
            if goal.get("wants_es"):
                bonus += float(changes.get("energy_shield") or 0.0) / 150.0 if isinstance(changes, dict) else 0.0
            if goal.get("wants_speed"):
                bonus += float(changes.get("movement_speed") or 0.0) * 0.5 if isinstance(changes, dict) else 0.0
        return (dps_ok, round(ehp + bonus, 2), res_ok, no_attr_break, round(deflect_delta, 1), round(eva_delta, 0), round(dps, 2))
    bonus = 0.0
    if goal and isinstance(changes, dict):
        if goal.get("wants_es"):
            bonus += float(changes.get("energy_shield") or 0.0) / 150.0
        if goal.get("wants_speed"):
            bonus += float(changes.get("movement_speed") or 0.0) * 0.5
    return (dps_ok, round(dps + ehp + bonus, 2), res_ok, no_attr_break, round(dps, 2))


def _build_why_summary(eval_row: dict[str, Any], price_text: str, goal: dict[str, Any] | None = None) -> str:
    parts: list[str] = []
    dps_pct = eval_row.get("dps_pct")
    ehp_pct = eval_row.get("ehp_pct")
    changes = eval_row.get("changes") or {}
    if isinstance(dps_pct, (int, float)) and dps_pct != 0:
        parts.append(f"{dps_pct:+.1f}% DPS")
    if isinstance(ehp_pct, (int, float)) and ehp_pct != 0:
        parts.append(f"{ehp_pct:+.1f}% EHP")
    if isinstance(changes, dict):
        eva = changes.get("evasion")
        defl = changes.get("deflect_chance")
        if isinstance(eva, (int, float)) and abs(eva) >= 200:
            parts.append(f"{int(round(eva)):+,} Eva")
        if isinstance(defl, (int, float)) and abs(defl) >= 2:
            parts.append(f"{defl:+.0f}% Deflect")
    core = ", ".join(parts) if parts else "Lateral stats"
    summary = f"{core} at {price_text}" if price_text else core
    short = eval_row.get("attributes_short")
    if short:
        if isinstance(short, dict):
            parts_short = []
            for k, v in short.items():
                if isinstance(v, dict) and "has" in v and "needed" in v:
                    parts_short.append(f"{k} ({v['has']}/{v['needed']})")
                else:
                    parts_short.append(f"{k} -{v}")
            missing = ", ".join(parts_short)
        else:
            missing = "attributes"
        summary += f" — short on {missing}"
    else:
        summary += " — meets all attributes"
    if goal and goal.get("keep_res"):
        summary += " · res lost" if _res_penalty(eval_row) == 0 else " · keeps resists"
    return summary


def apply_staged_items(
    build_xml: str,
    staged_items: list[dict[str, str]] | None,
    engine: Any,
    *,
    exclude_slot: str | None = None,
) -> tuple[str, dict[str, Any] | None]:
    """Equip staged virtual loadout items onto an in-memory copy of ``build_xml``."""
    xml = build_xml
    last_stats: dict[str, Any] | None = None
    if not staged_items:
        return xml, last_stats
    equip_fn = getattr(engine, "equip_item", None)
    if not callable(equip_fn):
        return xml, last_stats
    for entry in staged_items:
        slot = pob_slot(str(entry.get("slot") or ""))
        pob_text = str(entry.get("pob_text") or "").strip()
        if not slot or not pob_text:
            continue
        if exclude_slot and slot.lower() == exclude_slot.lower():
            continue
        res = equip_fn(xml, pob_text, slot)
        if isinstance(res, dict) and res.get("ok") and res.get("xml"):
            xml = str(res["xml"])
            if isinstance(res.get("stats"), dict):
                last_stats = res["stats"]
    return xml, last_stats


def _read_base_stats(build_xml: str, engine: Any) -> dict[str, Any]:
    audit_fn = getattr(engine, "audit_items", None)
    if callable(audit_fn):
        try:
            audit = audit_fn(build_xml)
            if isinstance(audit, dict) and isinstance(audit.get("base"), dict):
                return audit["base"]
        except Exception:
            pass
    return {}


def _pct_delta(before: float, after: float) -> float:
    if before <= 0:
        return 0.0
    return round(((after - before) / before) * 100.0, 1)


def evaluate_virtual_loadout(
    build_xml: str,
    staged_items: list[dict[str, str]] | None,
    engine: Any,
) -> dict[str, Any]:
    """Return combined PoB2 stats, resistances, and attributes after equipping all staged items."""
    base = _read_base_stats(build_xml, engine)
    _xml, after = apply_staged_items(build_xml, staged_items, engine)
    final = after if isinstance(after, dict) and after else base

    dps_before = float(base.get("CombinedDPS") or base.get("TotalDPS") or 0.0)
    dps_after = float(final.get("CombinedDPS") or final.get("TotalDPS") or dps_before)
    ehp_before = float(base.get("TotalEHP") or 0.0)
    ehp_after = float(final.get("TotalEHP") or ehp_before)

    str_has = int(round(float(final.get("Str") or 0)))
    dex_has = int(round(float(final.get("Dex") or 0)))
    int_has = int(round(float(final.get("Int") or 0)))
    str_req = int(round(float(final.get("ReqStr") or 0)))
    dex_req = int(round(float(final.get("ReqDex") or 0)))
    int_req = int(round(float(final.get("ReqInt") or 0)))

    short: dict[str, dict[str, int]] = {}
    if str_has < str_req:
        short["Str"] = {"has": str_has, "needed": str_req}
    if dex_has < dex_req:
        short["Dex"] = {"has": dex_has, "needed": dex_req}
    if int_has < int_req:
        short["Int"] = {"has": int_has, "needed": int_req}

    def _pair(key: str) -> dict[str, int]:
        b = int(round(float(base.get(key) or 0)))
        raw_a = final.get(key)
        a = int(round(float(raw_a))) if raw_a is not None else b
        return {"before": b, "after": a, "delta": a - b}

    return {
        "ok": True,
        "dps_before": round(dps_before),
        "dps_after": round(dps_after),
        "dps_pct": _pct_delta(dps_before, dps_after),
        "ehp_before": round(ehp_before),
        "ehp_after": round(ehp_after),
        "ehp_pct": _pct_delta(ehp_before, ehp_after),
        "defences": {
            "life": _pair("Life"),
            "energy_shield": _pair("EnergyShield"),
            "evasion": _pair("Evasion"),
            "evade_chance": _pair("EvadeChance"),
            "deflection_rating": _pair("DeflectionRating"),
            "deflect_chance": _pair("DeflectChance"),
        },
        "resists": {
            "fire": int(round(float(final.get("FireResist") or 0))),
            "cold": int(round(float(final.get("ColdResist") or 0))),
            "lightning": int(round(float(final.get("LightningResist") or 0))),
            "chaos": int(round(float(final.get("ChaosResist") or 0))),
        },
        "attributes": {
            "str": str_has,
            "dex": dex_has,
            "int": int_has,
            "req_str": str_req,
            "req_dex": dex_req,
            "req_int": int_req,
        },
        "attributes_short": short or None,
    }


def _upgrade_trade_spec(build_xml: str, slot_name: str, engine: Any) -> dict[str, Any] | None:
    """Return ``item_upgrades``'s roll-minimum ``trade_spec`` for ``slot_name`` when PoB2 supports it."""
    paperdoll_slot = POB_TO_PAPERDOLL_ALL_SETS.get(slot_name)
    if not paperdoll_slot:
        return None
    audit_fn = getattr(engine, "audit_items", None)
    try_mods_fn = getattr(engine, "try_mods", None)
    if not callable(audit_fn) or not callable(try_mods_fn):
        return None
    try:
        audit = audit_fn(build_xml)
        if not isinstance(audit, dict) or not audit.get("slots"):
            return None
        found = find_upgrades(audit, functools.partial(try_mods_fn, build_xml), paperdoll_slot)
        if found and isinstance(found[0].get("trade_spec"), dict):
            return dict(found[0]["trade_spec"])
    except Exception:
        return None
    return None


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
    max_listings: int = 20,
    goal_context: str | None = None,
    staged_items: list[dict[str, str]] | None = None,
    required_stats: list[str] | None = None,
    base_type: str | None = None,
    min_evasion: int | None = None,
    min_energy_shield: int | None = None,
    min_armour: int | None = None,
    assume_max_quality: bool = True,
    assume_max_sockets: bool = True,
    assume_auto_runes: bool = True,
) -> dict[str, Any]:
    """Fetch live trade listings via login-free filters (with virtual optimizations & staging) and rank in PoB2."""
    slot_name = pob_slot(slot)
    if not slot_name:
        return {"ok": False, "error": "unsupported_slot", "message": _REASONS["unsupported_slot"]}

    # Equip staged items from other slots onto an in-memory build XML before weighing/simming.
    working_xml = build_xml
    if staged_items:
        working_xml, _ = await asyncio.to_thread(
            apply_staged_items, build_xml, staged_items, engine, exclude_slot=slot_name
        )

    current_anoint = _current_amulet_anoint(working_xml) if slot_name == "Amulet" else None
    carry_runes = _current_slot_special_runes(working_xml, slot_name)
    goal = _parse_goal_context(goal_context)
    norm_focus = focus if focus in ("balanced", "offense", "defence") else "balanced"
    effective_focus = norm_focus
    if norm_focus == "balanced":
        if goal.get("prefer_defence") and not goal.get("prefer_offense"):
            effective_focus = "defence"
        elif goal.get("prefer_offense") and not goal.get("prefer_defence"):
            effective_focus = "offense"
    wait_budget = 25.0 if max_listings > 10 else 15.0
    fetched: dict[str, Any] | None = None

    clean_required = [str(s).strip() for s in (required_stats or []) if str(s).strip()]
    clean_base = (base_type or "").strip() or None
    has_explicit_filters = bool(
        clean_required or clean_base or min_evasion or min_energy_shield or min_armour or goal["keywords"]
    )

    # 1. Prefer item_upgrades' roll-minimum trade_spec ONLY when there are no explicit goal/AI filters.
    upgrade_spec = None if has_explicit_filters else await asyncio.to_thread(_upgrade_trade_spec, working_xml, slot_name, engine)
    if upgrade_spec:
        upgrade_spec.pop("weighted_sum", None)
        upgrade_spec["max_price"] = max_price
        upgrade_spec["price_currency"] = currency.lower()
        upgrade_spec["sort"] = (
            {"dps": "desc"}
            if _is_weapon_category(upgrade_spec.get("category"), slot_name)
            else {"price": "asc"}
        )
        if "roll_share" not in upgrade_spec:
            upgrade_spec["roll_share"] = 0.85
        if league:
            upgrade_spec["league"] = league
        if max_level:
            upgrade_spec["max_level"] = max_level

        fetched = await fetch_trade_listings(upgrade_spec, max_listings=max_listings, max_wait_s=wait_budget)
        if fetched.get("ok") and not (fetched.get("listings") or []):
            relaxed = {**upgrade_spec, "roll_share": 0.65}
            if int(relaxed.get("min_matches") or 1) > 1:
                relaxed["min_matches"] = max(1, int(relaxed["min_matches"]) - 1)
            fetched = await fetch_trade_listings(relaxed, max_listings=max_listings, max_wait_s=wait_budget)
        if fetched.get("ok") and not (fetched.get("listings") or []):
            fetched = None

    # 2. Goal-aware & AI-plan-aware login-free PoB2-weighed query.
    if fetched is None:
        filters, code = await asyncio.to_thread(_weigh, working_xml, slot_name, max_level)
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

        if effective_focus == "offense":
            picked_mods = offense_mods
        elif effective_focus == "defence":
            picked_mods = defence_mods
        else:
            picked_mods = all_mods

        if goal["keywords"]:
            kw_matches = [
                m for m in all_mods
                if any(kw in (m.get("text") or "").lower() for kw in goal["keywords"])
            ]
            if kw_matches:
                picked_mods = kw_matches + [m for m in picked_mods if m not in kw_matches]

        stat_ids: list[str] = []
        seen_ids: set[str] = set()
        for mod in picked_mods:
            sid = str(mod.get("id") or "").strip()
            if sid and sid not in seen_ids:
                seen_ids.add(sid)
                stat_ids.append(sid)
            if len(stat_ids) >= (3 if clean_required else 5):
                break

        # Auto-inject Deflection conversion suffix when user asks for Deflection on eligible slots
        auto_required = list(clean_required)
        if (
            goal.get("wants_deflection")
            and slot_name in ("Body Armour", "Boots", "Weapon 2")
            and not any("deflection" in s.lower() for s in auto_required)
        ):
            auto_required.append("Gain Deflection Rating equal to #% of Evasion Rating")

        is_weapon = _is_weapon_category(filters.get("category"), slot_name)
        base_spec: dict[str, Any] = {
            "category": filters["category"],
            "rarity": "nonunique",
            "max_price": max_price,
            "price_currency": currency.lower(),
            "sort": {"dps": "desc"} if is_weapon else {"price": "asc"},
        }
        if not is_weapon and (max_level is None or max_level >= 80):
            base_spec["min_item_level"] = 75
        if league:
            base_spec["league"] = league
        if max_level:
            base_spec["max_level"] = max_level
        if clean_base:
            base_spec["base_type"] = clean_base
        if min_evasion:
            base_spec["min_evasion"] = int(min_evasion)
        if min_energy_shield:
            base_spec["min_energy_shield"] = int(min_energy_shield)
        if min_armour:
            base_spec["min_armour"] = int(min_armour)

        min_matches = min(3, max(1, len(stat_ids) - 1)) if stat_ids else 1
        spec = {**base_spec}
        if auto_required:
            spec["required_stats"] = auto_required
            if stat_ids:
                spec["stats"] = stat_ids
                spec["min_matches"] = 1
        elif stat_ids:
            spec["stats"] = stat_ids
            spec["min_matches"] = min_matches

        fetched = await fetch_trade_listings(spec, max_listings=max_listings, max_wait_s=wait_budget)

        # Progressive relaxation when narrow AI/goal filters return 0 listings
        if fetched.get("ok") and not (fetched.get("listings") or []):
            relaxed_spec = dict(spec)
            if "base_type" in relaxed_spec:
                relaxed_spec.pop("base_type", None)
                fetched = await fetch_trade_listings(relaxed_spec, max_listings=max_listings, max_wait_s=wait_budget)
        if fetched.get("ok") and not (fetched.get("listings") or []):
            relaxed_spec = dict(base_spec)
            relaxed_spec.pop("base_type", None)
            for mk in ("min_evasion", "min_energy_shield", "min_armour"):
                if mk in relaxed_spec:
                    relaxed_spec[mk] = max(1, int(relaxed_spec[mk] // 2))
            if clean_required:
                relaxed_spec["required_stats"] = clean_required
            elif stat_ids and min_matches > 1:
                relaxed_spec["stats"] = stat_ids
                relaxed_spec["min_matches"] = min_matches - 1
            fetched = await fetch_trade_listings(relaxed_spec, max_listings=max_listings, max_wait_s=wait_budget)
        if fetched.get("ok") and not (fetched.get("listings") or []) and auto_required != clean_required:
            final_spec = dict(base_spec)
            final_spec.pop("base_type", None)
            if stat_ids:
                final_spec["stats"] = stat_ids
                final_spec["min_matches"] = 1
            fetched = await fetch_trade_listings(final_spec, max_listings=max_listings, max_wait_s=wait_budget)

    if not fetched.get("ok"):
        return fetched

    raw_listings = [
        entry
        for entry in (fetched.get("listings") or [])
        if (entry.get("item") or {}).get("identified") is not False
    ]
    query_id = str(fetched.get("query_id") or "")
    resolved_league = str(fetched.get("league") or league or "")

    def _eval_batch() -> list[dict[str, Any]]:
        ranked_rows: list[dict[str, Any]] = []
        for entry in raw_listings:
            summary = extract_listing_summary(
                entry, query_id=query_id, league=resolved_league, slot_name=slot_name
            )
            raw_eval = evaluate_listing_in_pob(working_xml, slot_name, entry, engine)
            if not raw_eval:
                continue
            final_eval, final_pob_text, virtual_edits = _apply_virtual_optimizations(
                working_xml,
                entry,
                raw_eval,
                slot_name,
                effective_focus,
                summary["craft_rules"],
                current_anoint,
                engine,
                carry_runes=carry_runes,
                goal=goal,
                assume_max_quality=assume_max_quality,
                assume_max_sockets=assume_max_sockets,
                assume_auto_runes=assume_auto_runes,
            )
            price_text = str((summary.get("price") or {}).get("text") or "")
            ranked_rows.append(
                {
                    **summary,
                    "why": _build_why_summary(final_eval, price_text, goal),
                    "verdict": final_eval.get("verdict"),
                    "raw_dps_pct": raw_eval.get("dps_pct"),
                    "raw_ehp_pct": raw_eval.get("ehp_pct"),
                    "dps_before": final_eval.get("dps_before"),
                    "dps_after": final_eval.get("dps_after"),
                    "dps_pct": final_eval.get("dps_pct"),
                    "ehp_before": final_eval.get("ehp_before"),
                    "ehp_after": final_eval.get("ehp_after"),
                    "ehp_pct": final_eval.get("ehp_pct"),
                    "attributes_short": final_eval.get("attributes_short"),
                    "changes": final_eval.get("changes") or {},
                    "pob_text": final_pob_text,
                    "virtual_edits": virtual_edits,
                }
            )
        return ranked_rows

    ranked = await asyncio.to_thread(_eval_batch)
    ranked.sort(key=lambda row: _rank_key(row, norm_focus, goal), reverse=True)

    return {
        "ok": True,
        "slot": slot_name,
        "focus": norm_focus,
        "league": resolved_league,
        "url": fetched.get("url"),
        "total": fetched.get("total", len(raw_listings)),
        "fetched_count": len(raw_listings),
        "evaluated_count": len(ranked),
        "partial": bool(fetched.get("partial", False)),
        "disclosure": fetched.get("disclosure"),
        "warnings": fetched.get("warnings") or [],
        "ranked": ranked[:10],
    }
