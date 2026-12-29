"""Cached PoE 2 currency and economy rates from poe.ninja (General, Equipment & Atlas)."""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

logger = logging.getLogger(__name__)

INDEX_STATE_URL = "https://poe.ninja/poe2/api/data/index-state"
EXCHANGE_OVERVIEW_URL = "https://poe.ninja/poe2/api/economy/exchange/current/overview"
STASH_OVERVIEW_URL = "https://poe.ninja/poe2/api/economy/stash/current/item/overview"
SEARCH_INDEX_URL = "https://poe.ninja/poe2/api/economy/exchange/current/search"
DEFAULT_LEAGUE_NAME = "Conquerors of Wraeclast"
DEFAULT_LEAGUE_SLUG = "conquerorsofwraeclast"
CACHE_TTL_S = 900  # 15 minutes
DISK_CACHE_PATH = Path(__file__).resolve().parent.parent / "data" / "poe_ninja_cache.json"
USER_AGENT = "PathOfAssistant/1.14.0"

CATEGORY_SPECS: tuple[dict[str, str], ...] = (
    # General (exchange overview)
    {"id": "Currency", "label": "Currency", "group": "general", "source_kind": "exchange", "web_slug": "currency"},
    {"id": "Fragments", "label": "Fragments", "group": "general", "source_kind": "exchange", "web_slug": "fragments"},
    {"id": "Abyss", "label": "Abyssal Bones", "group": "general", "source_kind": "exchange", "web_slug": "abyssal-bones"},
    {"id": "UncutGems", "label": "Uncut Gems", "group": "general", "source_kind": "exchange", "web_slug": "uncut-gems"},
    {"id": "LineageSupportGems", "label": "Lineage Gems", "group": "general", "source_kind": "exchange", "web_slug": "lineage-support-gems"},
    {"id": "Essences", "label": "Essences", "group": "general", "source_kind": "exchange", "web_slug": "essences"},
    {"id": "SoulCores", "label": "Soul Cores", "group": "general", "source_kind": "exchange", "web_slug": "soul-cores"},
    {"id": "Idols", "label": "Idols", "group": "general", "source_kind": "exchange", "web_slug": "idols"},
    {"id": "Runes", "label": "Runes", "group": "general", "source_kind": "exchange", "web_slug": "runes"},
    {"id": "Ritual", "label": "Omens", "group": "general", "source_kind": "exchange", "web_slug": "omens"},
    {"id": "Expedition", "label": "Expedition", "group": "general", "source_kind": "exchange", "web_slug": "expedition"},
    {"id": "Delirium", "label": "Liquid Emotions", "group": "general", "source_kind": "exchange", "web_slug": "delirium"},
    {"id": "Breach", "label": "Catalysts", "group": "general", "source_kind": "exchange", "web_slug": "breach"},
    {"id": "Verisium", "label": "Verisium", "group": "general", "source_kind": "exchange", "web_slug": "verisium"},
    {"id": "Forgemarks", "label": "Forgemarks & Bloodlines", "group": "general", "source_kind": "exchange", "web_slug": "forgemarks"},
    # Equipment (stash item overview)
    {"id": "UniqueWeapons", "label": "Unique Weapons", "group": "equipment", "source_kind": "stash", "web_slug": "unique-weapons"},
    {"id": "UniqueArmours", "label": "Unique Armours", "group": "equipment", "source_kind": "stash", "web_slug": "unique-armours"},
    {"id": "UniqueAccessories", "label": "Unique Accessories", "group": "equipment", "source_kind": "stash", "web_slug": "unique-accessories"},
    {"id": "UniqueFlasks", "label": "Unique Flasks", "group": "equipment", "source_kind": "stash", "web_slug": "unique-flasks"},
    {"id": "UniqueCharms", "label": "Unique Charms", "group": "equipment", "source_kind": "stash", "web_slug": "unique-charms"},
    {"id": "UniqueJewels", "label": "Unique Jewels", "group": "equipment", "source_kind": "stash", "web_slug": "unique-jewels"},
    {"id": "UniqueSanctumRelics", "label": "Unique Relics", "group": "equipment", "source_kind": "stash", "web_slug": "unique-relics"},
    # Atlas (stash item overview)
    {"id": "UniqueTablets", "label": "Unique Tablets", "group": "atlas", "source_kind": "stash", "web_slug": "unique-tablets"},
    {"id": "PrecursorTablets", "label": "Precursor Tablets", "group": "atlas", "source_kind": "stash", "web_slug": "precursor-tablets"},
)

ALLOWED_TYPES: tuple[str, ...] = tuple(spec["id"] for spec in CATEGORY_SPECS)
_SPECS_BY_ID: dict[str, dict[str, str]] = {spec["id"]: spec for spec in CATEGORY_SPECS}
_ALLOWED_TYPES_BY_LOWER: dict[str, str] = {spec["id"].lower(): spec["id"] for spec in CATEGORY_SPECS}
_TYPE_ALIASES: dict[str, str] = {
    "omens": "Ritual",
    "abyssalbones": "Abyss",
    "lineagegems": "LineageSupportGems",
    "liquidemotions": "Delirium",
    "catalysts": "Breach",
    "uniquerelics": "UniqueSanctumRelics",
    "forgemarksandbloodlines": "Forgemarks",
    "soulcores": "SoulCores",
    "uncutgems": "UncutGems",
    "uniqueweapons": "UniqueWeapons",
    "uniquearmours": "UniqueArmours",
    "uniqueaccessories": "UniqueAccessories",
    "uniqueflasks": "UniqueFlasks",
    "uniquecharms": "UniqueCharms",
    "uniquejewels": "UniqueJewels",
    "uniquetables": "UniqueTablets",
    "uniquetablets": "UniqueTablets",
    "precursortablets": "PrecursorTablets",
}

_index_cache: tuple[float, list[dict[str, Any]]] | None = None
_overview_cache: dict[tuple[str, str], tuple[float, dict[str, Any]]] = {}
_search_index_cache: dict[str, tuple[float, dict[str, list[dict[str, Any]]]]] = {}
_search_index_lower_cache: dict[str, tuple[float, dict[str, tuple[str, ...]]]] = {}
_search_results_cache: dict[tuple[str, str, int], tuple[float, dict[str, Any]]] = {}
_SEARCH_RESULTS_CACHE_MAX = 128

_CURRENCY_CONTEXT_RE = re.compile(
    r"\b("
    r"craft(?:ing|ed|s)?|currency|currencies|divine(?:s)?|exalt(?:ed|s)?|chaos|"
    r"annul(?:ment|s)?|fractur(?:e|ed|ing)|essence(?:s)?|omen(?:s)?|"
    r"profit(?:able|ability)?|cost(?:s|ing)?|worth|price(?:s|d|ing)?|cheap(?:er|est)?|"
    r"budget|flip(?:ping)?|poe\.ninja|orb(?:s)?|vaals?|regal(?:s)?|alch(?:emy|s)?|"
    r"whittl(?:e|ing)|desecrat(?:e|ed|ion)|exchange rate|fragment(?:s)?|catalyst(?:s)?|"
    r"tablet(?:s)?|idol(?:s)?|verisium|forgemark(?:s)?|soul ?core(?:s)?"
    r")\b",
    re.IGNORECASE,
)

# Priority order for compact LLM context injection.
_PRIORITY_CURRENCY_NAMES = (
    "divine orb",
    "exalted orb",
    "chaos orb",
    "orb of annulment",
    "fracturing orb",
    "orb of alchemy",
    "regal orb",
    "vaal orb",
    "orb of chance",
    "greater exalted orb",
    "perfect exalted orb",
    "greater chaos orb",
    "perfect chaos orb",
    "greater regal orb",
    "perfect regal orb",
    "greater orb of augmentation",
    "perfect orb of augmentation",
    "greater orb of transmutation",
    "perfect orb of transmutation",
    "mirror of kalandra",
    "hinekoras lock",
    "hinekora's lock",
)


def _slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (value or "").lower())


def _canonical_type(overview_type: str | None) -> str | None:
    if not overview_type:
        return "Currency"
    raw = overview_type.strip().lower()
    if raw in _ALLOWED_TYPES_BY_LOWER:
        return _ALLOWED_TYPES_BY_LOWER[raw]
    slug = _slugify(raw)
    if slug in _TYPE_ALIASES:
        return _TYPE_ALIASES[slug]
    for spec in CATEGORY_SPECS:
        if _slugify(spec["label"]) == slug or _slugify(spec["web_slug"]) == slug:
            return spec["id"]
    return None


def _get_spec(overview_type: str) -> dict[str, str]:
    return _SPECS_BY_ID.get(
        overview_type,
        {
            "id": overview_type,
            "label": overview_type,
            "group": "general",
            "source_kind": "exchange",
            "web_slug": overview_type.lower(),
        },
    )


def _read_disk_cache() -> dict[str, Any]:
    try:
        data = json.loads(DISK_CACHE_PATH.read_text(encoding="utf-8"))
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _write_disk_cache(key: str, payload: dict[str, Any]) -> None:
    try:
        cache_data = _read_disk_cache()
        cache_data[key] = payload
        DISK_CACHE_PATH.parent.mkdir(parents=True, exist_ok=True)
        tmp = DISK_CACHE_PATH.with_name(DISK_CACHE_PATH.name + ".tmp")
        tmp.write_text(json.dumps(cache_data, ensure_ascii=False), encoding="utf-8")
        tmp.replace(DISK_CACHE_PATH)
    except OSError:
        logger.debug("Could not persist poe.ninja cache", exc_info=True)


def _disk_cache_key(league_slug: str, overview_type: str) -> str:
    return f"{league_slug.lower()}::{overview_type.lower()}"


def _pick_default_league_from_index(leagues: list[dict[str, Any]]) -> tuple[str, str]:
    for entry in leagues:
        if entry.get("indexed") and not entry.get("hardcore") and not entry.get("isPrivate"):
            name = str(entry.get("name") or "").strip()
            slug = str(entry.get("url") or "").strip() or _slugify(name)
            if name and slug:
                return name, slug
    for entry in leagues:
        if not entry.get("hardcore") and not entry.get("isPrivate"):
            name = str(entry.get("name") or "").strip()
            slug = str(entry.get("url") or "").strip() or _slugify(name)
            if name and slug:
                return name, slug
    return DEFAULT_LEAGUE_NAME, DEFAULT_LEAGUE_SLUG


def _match_league_from_index(
    league: str, leagues: list[dict[str, Any]]
) -> tuple[str, str] | None:
    target_lower = league.strip().lower()
    target_slug = _slugify(league)
    for entry in leagues:
        name = str(entry.get("name") or "").strip()
        display = str(entry.get("displayName") or "").strip()
        slug = str(entry.get("url") or "").strip() or _slugify(name)
        if not name:
            continue
        if (
            target_lower in (name.lower(), display.lower(), slug.lower())
            or target_slug in (_slugify(name), _slugify(display), _slugify(slug))
        ):
            return name, slug
    return None


async def _fetch_index_leagues(client: httpx.AsyncClient) -> list[dict[str, Any]]:
    global _index_cache
    now = time.time()
    if _index_cache and (now - _index_cache[0]) < CACHE_TTL_S:
        return _index_cache[1]
    try:
        resp = await client.get(INDEX_STATE_URL)
        resp.raise_for_status()
        data = resp.json()
        leagues = data.get("economyLeagues") if isinstance(data, dict) else None
        if isinstance(leagues, list) and leagues:
            clean = [entry for entry in leagues if isinstance(entry, dict)]
            _index_cache = (now, clean)
            return clean
    except Exception:
        logger.debug("Could not fetch poe.ninja index-state", exc_info=True)
    return _index_cache[1] if _index_cache else []


async def resolve_league(
    league: str | None = None, client: httpx.AsyncClient | None = None
) -> tuple[str, str]:
    """Resolve a PoE 2 league name or slug against poe.ninja's economy index."""
    cleaned = (league or "").strip()
    leagues: list[dict[str, Any]] = []
    if client is not None:
        leagues = await _fetch_index_leagues(client)
    elif _index_cache and (time.time() - _index_cache[0]) < CACHE_TTL_S:
        leagues = _index_cache[1]
    else:
        try:
            async with httpx.AsyncClient(
                timeout=10.0,
                follow_redirects=True,
                headers={"User-Agent": USER_AGENT, "Accept": "application/json"},
            ) as owned:
                leagues = await _fetch_index_leagues(owned)
        except Exception:
            leagues = []

    if cleaned:
        matched = _match_league_from_index(cleaned, leagues)
        if matched:
            return matched
        return cleaned, _slugify(cleaned) or DEFAULT_LEAGUE_SLUG

    if leagues:
        return _pick_default_league_from_index(leagues)
    return DEFAULT_LEAGUE_NAME, DEFAULT_LEAGUE_SLUG


def _to_float(value: Any, default: float = 0.0) -> float:
    try:
        num = float(value)
        return num if num == num else default
    except (TypeError, ValueError):
        return default


def normalize_overview(
    raw: dict[str, Any],
    *,
    league_name: str,
    league_slug: str,
    overview_type: str,
) -> dict[str, Any]:
    """Normalize a poe.ninja PoE 2 exchange or stash overview payload into flat item rates."""
    spec = _get_spec(overview_type)
    source_kind = spec["source_kind"]
    core = raw.get("core") if isinstance(raw.get("core"), dict) else {}
    rates = core.get("rates") if isinstance(core.get("rates"), dict) else {}

    divine_to_exalted = _to_float(rates.get("exalted"), 0.0)
    divine_to_chaos = _to_float(rates.get("chaos"), 0.0)
    chaos_to_exalted = (
        round(divine_to_exalted / divine_to_chaos, 2)
        if divine_to_exalted > 0 and divine_to_chaos > 0
        else 0.0
    )

    parsed_items: list[dict[str, Any]] = []

    if source_kind == "stash" or (not raw.get("items") and raw.get("lines")):
        for line in raw.get("lines") or []:
            if not isinstance(line, dict):
                continue
            item_id = str(
                line.get("detailsId") or line.get("itemId") or line.get("id") or ""
            ).strip()
            if not item_id:
                continue
            primary_value = _to_float(line.get("primaryValue"), 0.0)
            listing_count = int(_to_float(line.get("listingCount"), 0.0))
            sparkline = line.get("sparkLine") if isinstance(line.get("sparkLine"), dict) else (
                line.get("sparkline") if isinstance(line.get("sparkline"), dict) else {}
            )
            change_7d = sparkline.get("totalChange")
            change_7d_pct = round(_to_float(change_7d, 0.0), 2) if change_7d is not None else None
            raw_cat = str(line.get("category") or spec["label"]).strip().strip("[]")
            base_type = str(line.get("baseType") or "").strip() or None
            variant = str(line.get("variant") or "").strip() or None

            parsed_items.append(
                {
                    "id": item_id,
                    "name": str(line.get("name") or item_id),
                    "category": raw_cat or spec["label"],
                    "category_id": spec["id"],
                    "category_label": spec["label"],
                    "group": spec["group"],
                    "details_id": str(line.get("detailsId") or item_id),
                    "base_type": base_type,
                    "variant": variant,
                    "image": str(line.get("icon") or "") or None,
                    "divine_value": round(primary_value, 6),
                    "exalted_value": round(primary_value * divine_to_exalted, 2)
                    if divine_to_exalted > 0
                    else 0.0,
                    "chaos_value": round(primary_value * divine_to_chaos, 2)
                    if divine_to_chaos > 0
                    else 0.0,
                    "volume_divine": 0.0,
                    "listing_count": listing_count,
                    "corrupted": bool(line.get("corrupted", False)),
                    "change_7d_pct": change_7d_pct,
                }
            )
        parsed_items.sort(
            key=lambda it: (it.get("divine_value", 0.0), it.get("listing_count", 0)),
            reverse=True,
        )
    else:
        items_by_id: dict[str, dict[str, Any]] = {}
        for entry in raw.get("items") or []:
            if isinstance(entry, dict) and entry.get("id"):
                items_by_id[str(entry["id"])] = entry

        for line in raw.get("lines") or []:
            if not isinstance(line, dict) or not line.get("id"):
                continue
            item_id = str(line["id"])
            meta = items_by_id.get(item_id, {})
            primary_value = _to_float(line.get("primaryValue"), 0.0)
            volume_primary = _to_float(line.get("volumePrimaryValue"), 0.0)
            sparkline = line.get("sparkline") if isinstance(line.get("sparkline"), dict) else {}
            change_7d = sparkline.get("totalChange")
            change_7d_pct = round(_to_float(change_7d, 0.0), 2) if change_7d is not None else None

            parsed_items.append(
                {
                    "id": item_id,
                    "name": str(meta.get("name") or item_id),
                    "category": str(meta.get("category") or spec["label"]),
                    "category_id": spec["id"],
                    "category_label": spec["label"],
                    "group": spec["group"],
                    "details_id": str(meta.get("detailsId") or item_id),
                    "base_type": None,
                    "variant": None,
                    "image": str(meta.get("image") or "") or None,
                    "divine_value": round(primary_value, 6),
                    "exalted_value": round(primary_value * divine_to_exalted, 2)
                    if divine_to_exalted > 0
                    else 0.0,
                    "chaos_value": round(primary_value * divine_to_chaos, 2)
                    if divine_to_chaos > 0
                    else 0.0,
                    "volume_divine": round(volume_primary, 1),
                    "listing_count": None,
                    "corrupted": False,
                    "change_7d_pct": change_7d_pct,
                }
            )
        parsed_items.sort(key=lambda it: it.get("volume_divine", 0.0), reverse=True)

    return {
        "ok": True,
        "source": "poe.ninja",
        "source_url": f"https://poe.ninja/poe2/economy/{league_slug}/{spec['web_slug']}",
        "league": league_name,
        "league_slug": league_slug,
        "type": spec["id"],
        "label": spec["label"],
        "group": spec["group"],
        "fetched_at": int(time.time()),
        "core_rates": {
            "divine_to_exalted": round(divine_to_exalted, 2) if divine_to_exalted > 0 else 0.0,
            "divine_to_chaos": round(divine_to_chaos, 2) if divine_to_chaos > 0 else 0.0,
            "chaos_to_exalted": chaos_to_exalted,
        },
        "items": parsed_items,
    }


def _item_matches_query(item: dict[str, Any], q_lower: str) -> bool:
    fields = (
        item.get("name"),
        item.get("id"),
        item.get("category"),
        item.get("category_label"),
        item.get("base_type"),
        item.get("variant"),
    )
    return any(q_lower in str(f or "").lower() for f in fields)


def _apply_filter_and_limit(
    overview: dict[str, Any], *, query: str | None = None, limit: int | None = None
) -> dict[str, Any]:
    if not overview.get("ok"):
        return overview
    items = list(overview.get("items") or [])
    if query and query.strip():
        q = query.strip().lower()
        items = [it for it in items if _item_matches_query(it, q)]
    if limit is not None and limit > 0:
        items = items[:limit]
    return {**overview, "items": items}


def _store_search_index(league_slug: str, clean: dict[str, list[dict[str, Any]]], now: float) -> None:
    key = league_slug.lower()
    _search_index_cache[key] = (now, clean)
    _search_index_lower_cache[key] = (
        now,
        {
            cat_id: tuple(str(e.get("name") or "").lower() for e in entries if e.get("name"))
            for cat_id, entries in clean.items()
        },
    )
    # Invalidate cached search results for this league whenever the index refreshes.
    stale_keys = [k for k in _search_results_cache if k[0] == key]
    for k in stale_keys:
        _search_results_cache.pop(k, None)


def _get_warm_search_index_lower(league_slug: str) -> dict[str, tuple[str, ...]] | None:
    key = league_slug.lower()
    now = time.time()
    cached = _search_index_cache.get(key)
    if not cached or (now - cached[0]) >= CACHE_TTL_S:
        return None
    cached_lower = _search_index_lower_cache.get(key)
    if cached_lower and cached_lower[0] == cached[0]:
        return cached_lower[1]
    lowered = {
        cat_id: tuple(str(e.get("name") or "").lower() for e in entries if e.get("name"))
        for cat_id, entries in cached[1].items()
    }
    _search_index_lower_cache[key] = (cached[0], lowered)
    return lowered


async def _fetch_search_index(
    league_name: str, league_slug: str, client: httpx.AsyncClient, force: bool = False
) -> dict[str, list[dict[str, Any]]]:
    key = league_slug.lower()
    now = time.time()
    cached = _search_index_cache.get(key)
    if not force and cached and (now - cached[0]) < CACHE_TTL_S:
        return cached[1]
    try:
        resp = await client.get(f"{SEARCH_INDEX_URL}?league={quote(league_name)}")
        resp.raise_for_status()
        data = resp.json()
        raw_items = data.get("items") if isinstance(data, dict) else None
        if isinstance(raw_items, dict):
            clean: dict[str, list[dict[str, Any]]] = {}
            for cat_id, entries in raw_items.items():
                if isinstance(entries, list):
                    clean[str(cat_id)] = [e for e in entries if isinstance(e, dict)]
            _store_search_index(key, clean, now)
            return clean
    except Exception:
        logger.debug("Could not fetch poe.ninja search index (%s)", league_name, exc_info=True)
    return cached[1] if cached else {}


async def fetch_poe_ninja_overview(
    overview_type: str = "Currency",
    league: str | None = None,
    query: str | None = None,
    limit: int | None = None,
    force: bool = False,
) -> dict[str, Any]:
    """Fetch and cache a PoE 2 exchange or stash overview from poe.ninja."""
    canonical_type = _canonical_type(overview_type)
    if not canonical_type:
        return {
            "ok": False,
            "source": "poe.ninja",
            "error": "invalid_type",
            "message": f"Unsupported overview type '{overview_type}'. Allowed: {', '.join(ALLOWED_TYPES)}.",
        }

    spec = _get_spec(canonical_type)
    cleaned_league = (league or "").strip()
    if not force:
        hint_slug = _slugify(cleaned_league) if cleaned_league else DEFAULT_LEAGUE_SLUG
        mem_key = (hint_slug, canonical_type.lower())
        cached = _overview_cache.get(mem_key)
        if cached and (time.time() - cached[0]) < CACHE_TTL_S:
            return _apply_filter_and_limit(cached[1], query=query, limit=limit)

    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    league_name = cleaned_league or DEFAULT_LEAGUE_NAME
    league_slug = _slugify(league_name) or DEFAULT_LEAGUE_SLUG
    base_url = STASH_OVERVIEW_URL if spec["source_kind"] == "stash" else EXCHANGE_OVERVIEW_URL

    try:
        async with httpx.AsyncClient(
            timeout=10.0, follow_redirects=True, headers=headers
        ) as client:
            league_name, league_slug = await resolve_league(league, client=client)
            mem_key = (league_slug.lower(), canonical_type.lower())
            if not force:
                cached = _overview_cache.get(mem_key)
                if cached and (time.time() - cached[0]) < CACHE_TTL_S:
                    return _apply_filter_and_limit(cached[1], query=query, limit=limit)

            url = f"{base_url}?league={quote(league_name)}&type={quote(canonical_type)}"
            resp = await client.get(url)
            resp.raise_for_status()
            raw = resp.json()
            if not isinstance(raw, dict):
                raise ValueError("Unexpected poe.ninja response format.")

            normalized = normalize_overview(
                raw,
                league_name=league_name,
                league_slug=league_slug,
                overview_type=canonical_type,
            )
            _overview_cache[mem_key] = (time.time(), normalized)
            _write_disk_cache(_disk_cache_key(league_slug, canonical_type), normalized)
            stale_keys = [k for k in _search_results_cache if k[0] == league_slug.lower()]
            for k in stale_keys:
                _search_results_cache.pop(k, None)
            return _apply_filter_and_limit(normalized, query=query, limit=limit)
    except Exception as exc:
        logger.debug("poe.ninja fetch failed (%s, %s): %s", league_name, canonical_type, exc)
        disk = _read_disk_cache()
        stale = disk.get(_disk_cache_key(league_slug, canonical_type))
        if not isinstance(stale, dict) and league_slug.lower() != DEFAULT_LEAGUE_SLUG:
            stale = disk.get(_disk_cache_key(DEFAULT_LEAGUE_SLUG, canonical_type))
        if isinstance(stale, dict) and stale.get("ok"):
            return _apply_filter_and_limit({**stale, "stale": True}, query=query, limit=limit)
        return {
            "ok": False,
            "source": "poe.ninja",
            "error": "unavailable",
            "message": f"Could not fetch live poe.ninja {spec['label']} rates for {league_name}: {exc}",
        }


async def search_poe_ninja_all(
    query: str,
    league: str | None = None,
    limit: int = 80,
    force: bool = False,
) -> dict[str, Any]:
    """Search across all 24 PoE 2 poe.ninja categories using the search index to fetch selectively."""
    q = (query or "").strip()
    if not q:
        return {
            "ok": False,
            "source": "poe.ninja",
            "error": "empty_query",
            "message": "Search query cannot be empty.",
        }

    q_lower = q.lower()
    cleaned_league = (league or "").strip()
    league_name = cleaned_league or DEFAULT_LEAGUE_NAME
    league_slug = _slugify(league_name) or DEFAULT_LEAGUE_SLUG
    now = time.time()

    # Fast path: resolve league & search index from memory without constructing httpx.AsyncClient.
    index_lower: dict[str, tuple[str, ...]] | None = None
    if not force and _index_cache and (now - _index_cache[0]) < CACHE_TTL_S:
        if cleaned_league:
            matched = _match_league_from_index(cleaned_league, _index_cache[1])
            league_name, league_slug = matched if matched else (cleaned_league, _slugify(cleaned_league) or DEFAULT_LEAGUE_SLUG)
        else:
            league_name, league_slug = _pick_default_league_from_index(_index_cache[1])
        index_lower = _get_warm_search_index_lower(league_slug)
        if index_lower is not None:
            res_key = (league_slug.lower(), q_lower, int(limit or 0))
            cached_res = _search_results_cache.get(res_key)
            if cached_res and (now - cached_res[0]) < CACHE_TTL_S:
                return cached_res[1]

    headers = {"User-Agent": USER_AGENT, "Accept": "application/json"}
    if index_lower is None:
        search_index: dict[str, list[dict[str, Any]]] = {}
        try:
            async with httpx.AsyncClient(
                timeout=10.0, follow_redirects=True, headers=headers
            ) as client:
                league_name, league_slug = await resolve_league(league, client=client)
                search_index = await _fetch_search_index(league_name, league_slug, client, force=force)
        except Exception:
            logger.debug("Could not resolve league/search index for poe.ninja search", exc_info=True)
        if search_index:
            index_lower = _get_warm_search_index_lower(league_slug) or {
                cat_id: tuple(str(e.get("name") or "").lower() for e in entries if e.get("name"))
                for cat_id, entries in search_index.items()
            }

    matched_cats: list[str] = []
    if index_lower:
        for spec in CATEGORY_SPECS:
            cat_id = spec["id"]
            if q_lower in spec["label"].lower() or q_lower in cat_id.lower():
                matched_cats.append(cat_id)
                continue
            names = index_lower.get(cat_id) or ()
            if any(q_lower in name for name in names):
                matched_cats.append(cat_id)
    else:
        # Fallback if search index endpoint is unavailable: search already-cached categories + General core
        matched_cats = [spec["id"] for spec in CATEGORY_SPECS if spec["group"] == "general"]

    sem = asyncio.Semaphore(6)

    async def _fetch_cat(cat_id: str) -> dict[str, Any]:
        async with sem:
            return await fetch_poe_ninja_overview(
                overview_type=cat_id, league=league_name, query=q, force=force
            )

    results = await asyncio.gather(*(_fetch_cat(cat_id) for cat_id in matched_cats))

    merged: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    core_rates: dict[str, float] = {}
    any_stale = False

    for res in results:
        if not res.get("ok"):
            continue
        if res.get("stale"):
            any_stale = True
        if not core_rates and (res.get("core_rates") or {}).get("divine_to_exalted", 0) > 0:
            core_rates = res["core_rates"]
        for it in res.get("items") or []:
            cat_id = str(it.get("category_id") or res.get("type") or "")
            item_id = str(it.get("id") or "")
            key = (cat_id, item_id)
            if key in seen:
                continue
            seen.add(key)
            merged.append(it)

    if not core_rates:
        currency_ov = await fetch_poe_ninja_overview("Currency", league=league_name, force=False)
        if currency_ov.get("ok"):
            core_rates = currency_ov.get("core_rates") or {}

    merged.sort(
        key=lambda it: (
            _to_float(it.get("volume_divine"), 0.0),
            _to_float(it.get("divine_value"), 0.0),
            _to_float(it.get("listing_count"), 0.0),
        ),
        reverse=True,
    )
    total_matches = len(merged)
    if limit and limit > 0:
        merged = merged[:limit]

    payload = {
        "ok": True,
        "source": "poe.ninja",
        "league": league_name,
        "league_slug": league_slug,
        "query": q,
        "matched_categories": matched_cats,
        "total_matches": total_matches,
        "stale": any_stale,
        "core_rates": core_rates,
        "items": merged,
    }
    if not force and not any_stale and index_lower is not None:
        if len(_search_results_cache) >= _SEARCH_RESULTS_CACHE_MAX:
            oldest_key = min(_search_results_cache, key=lambda k: _search_results_cache[k][0])
            _search_results_cache.pop(oldest_key, None)
        _search_results_cache[(league_slug.lower(), q_lower, int(limit or 0))] = (time.time(), payload)
    return payload


def needs_currency_context(text: str) -> bool:
    """Return True if the user message likely benefits from live PoE 2 currency prices."""
    if not text or not text.strip():
        return False
    return bool(_CURRENCY_CONTEXT_RE.search(text))


def _fmt_rate(value: float) -> str:
    if value >= 100:
        return f"{value:.0f}"
    if value >= 10:
        return f"{value:.1f}"
    if value >= 1:
        return f"{value:.2f}"
    if value >= 0.01:
        return f"{value:.3f}"
    return f"{value:.4f}"


def format_currency_rates_block(overview: dict[str, Any], max_items: int = 18) -> str:
    """Format a compact markdown block of live poe.ninja PoE 2 currency rates for LLM context."""
    if not overview.get("ok"):
        return ""

    league = overview.get("league") or DEFAULT_LEAGUE_NAME
    source_url = overview.get("source_url") or (
        f"https://poe.ninja/poe2/economy/{DEFAULT_LEAGUE_SLUG}/currency"
    )
    core = overview.get("core_rates") or {}
    div_to_ex = _to_float(core.get("divine_to_exalted"), 0.0)
    div_to_ch = _to_float(core.get("divine_to_chaos"), 0.0)
    ch_to_ex = _to_float(core.get("chaos_to_exalted"), 0.0)

    lines = [
        "### LIVE POE.NINJA CURRENCY RATES (PoE 2)",
        f"League: {league} | Source: {source_url}"
        + (" (cached offline copy)" if overview.get("stale") else ""),
    ]
    if div_to_ex > 0 and div_to_ch > 0:
        lines.append(
            f"Core ratios: 1 Divine Orb = {_fmt_rate(div_to_ex)} Exalted Orbs = "
            f"{_fmt_rate(div_to_ch)} Chaos Orbs | 1 Chaos Orb = {_fmt_rate(ch_to_ex)} Exalted Orbs"
        )

    all_items = list(overview.get("items") or [])
    by_name = {str(it.get("name") or "").strip().lower(): it for it in all_items}
    selected: list[dict[str, Any]] = []
    seen_ids: set[str] = set()

    for name in _PRIORITY_CURRENCY_NAMES:
        item = by_name.get(name)
        if item and item.get("id") not in seen_ids:
            selected.append(item)
            seen_ids.add(str(item["id"]))
        if len(selected) >= max_items:
            break

    if len(selected) < max_items:
        for item in all_items:
            item_id = str(item.get("id") or "")
            if item_id and item_id not in seen_ids:
                selected.append(item)
                seen_ids.add(item_id)
            if len(selected) >= max_items:
                break

    if selected:
        lines.append("Key rates (per 1 unit):")
        for it in selected:
            name = str(it.get("name") or it.get("id"))
            ex = _to_float(it.get("exalted_value"), 0.0)
            dv = _to_float(it.get("divine_value"), 0.0)
            if name.lower() == "divine orb":
                lines.append(f"- {name}: {_fmt_rate(div_to_ex)} Exalted / {_fmt_rate(div_to_ch)} Chaos")
            elif dv >= 0.5:
                lines.append(f"- {name}: {_fmt_rate(dv)} Divine ({_fmt_rate(ex)} Exalted)")
            else:
                lines.append(f"- {name}: {_fmt_rate(ex)} Exalted ({_fmt_rate(dv)} Divine)")

    lines.append(
        "Use `currency-rates --type <Category> --query \"<name>\"` or `currency-rates --all-categories --query \"<name>\"` "
        "for live prices across all 24 poe.ninja categories (Fragments, Essences, Omens, Runes, SoulCores, UniqueWeapons/Armours/etc., Tablets)."
    )
    return "\n".join(lines)


def fetch_poe_ninja_overview_sync(
    overview_type: str = "Currency",
    league: str | None = None,
    query: str | None = None,
    limit: int | None = None,
) -> dict[str, Any]:
    """Convenience sync wrapper for CLI scripts."""
    return asyncio.run(
        fetch_poe_ninja_overview(
            overview_type=overview_type,
            league=league,
            query=query,
            limit=limit,
        )
    )
