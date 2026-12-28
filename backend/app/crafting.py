"""Offline Path of Exile 2 crafting planner, simulator, and PoB2 evaluator.

Reads base items, modifiers, and essences straight from the user's local
Path of Building 2 ``Data/`` folder (no external network requests).
"""

from __future__ import annotations

import copy
import logging
import math
import random
import re
from pathlib import Path
from typing import Any

from app.item_trial import try_item
from app.pob_data import FollowsPob2
from app.pob_engine import find_pob2_install

logger = logging.getLogger(__name__)

SKIP_BASE_FILES = frozenset(
    {
        "coin.lua",
        "fishing.lua",
        "incursionlimb.lua",
        "flask.lua",
        "jewel.lua",
    }
)

TIER_MIN_ILVL: dict[str, int] = {
    "normal": 1,
    "greater": 55,
    "perfect": 70,
}

WEIGHT_NOTE = "Equal-weight eligible pool from local PoB2 data"

OMENS_CATALOG: list[dict[str, str]] = [
    {
        "id": "omen_sinistral_exaltation",
        "name": "Omen of Sinistral Exaltation",
        "applies_to": "exalt",
        "effect": "Forces Exalted Orb to add a Prefix.",
    },
    {
        "id": "omen_dextral_exaltation",
        "name": "Omen of Dextral Exaltation",
        "applies_to": "exalt",
        "effect": "Forces Exalted Orb to add a Suffix.",
    },
    {
        "id": "omen_greater_exaltation",
        "name": "Omen of Greater Exaltation",
        "applies_to": "exalt",
        "effect": "Exalted Orb adds 2 modifiers (when space allows).",
    },
    {
        "id": "omen_homogenising_exaltation",
        "name": "Omen of Homogenising Exaltation",
        "applies_to": "exalt",
        "effect": "Only rolls modifiers sharing a tag with an existing modifier on the item.",
    },
    {
        "id": "omen_whittling",
        "name": "Omen of Whittling",
        "applies_to": "chaos",
        "effect": "Chaos Orb removes the lowest-iLvl non-fractured modifier.",
    },
    {
        "id": "omen_sinistral_erasure",
        "name": "Omen of Sinistral Erasure",
        "applies_to": "chaos",
        "effect": "Chaos Orb removes a Prefix.",
    },
    {
        "id": "omen_dextral_erasure",
        "name": "Omen of Dextral Erasure",
        "applies_to": "chaos",
        "effect": "Chaos Orb removes a Suffix.",
    },
    {
        "id": "omen_sinistral_annulment",
        "name": "Omen of Sinistral Annulment",
        "applies_to": "annul",
        "effect": "Orb of Annulment removes a Prefix.",
    },
    {
        "id": "omen_dextral_annulment",
        "name": "Omen of Dextral Annulment",
        "applies_to": "annul",
        "effect": "Orb of Annulment removes a Suffix.",
    },
    {
        "id": "omen_sinistral_necromancy",
        "name": "Omen of Sinistral Necromancy",
        "applies_to": "desecrate",
        "effect": "Desecrate forces a Prefix.",
    },
    {
        "id": "omen_dextral_necromancy",
        "name": "Omen of Dextral Necromancy",
        "applies_to": "desecrate",
        "effect": "Desecrate forces a Suffix.",
    },
]

_OMEN_IDS = frozenset(o["id"] for o in OMENS_CATALOG)

# Base type normalization for matching Essence.lua keys to Bases/*.lua types.
_BASE_TYPE_SLOT_HINT: dict[str, str] = {
    "bow": "Weapon 1",
    "crossbow": "Weapon 1",
    "dagger": "Weapon 1",
    "claw": "Weapon 1",
    "flail": "Weapon 1",
    "one hand axe": "Weapon 1",
    "one hand mace": "Weapon 1",
    "one hand sword": "Weapon 1",
    "sceptre": "Weapon 1",
    "spear": "Weapon 1",
    "staff": "Weapon 1",
    "talisman": "Weapon 1",
    "trap tool": "Weapon 1",
    "traptool": "Weapon 1",
    "two hand axe": "Weapon 1",
    "two hand mace": "Weapon 1",
    "two hand sword": "Weapon 1",
    "wand": "Weapon 1",
    "warstaff": "Weapon 1",
    "quiver": "Weapon 2",
    "focus": "Weapon 2",
    "buckler": "Weapon 2",
    "targe": "Weapon 2",
    "tower shield": "Weapon 2",
    "crest shield": "Weapon 2",
    "shield": "Weapon 2",
    "helmet": "Helmet",
    "body armour": "Body Armour",
    "gloves": "Gloves",
    "boots": "Boots",
    "amulet": "Amulet",
    "belt": "Belt",
    "ring": "Ring 1",
}

_ENTRY_RE = re.compile(r'^\s*\["([^"]+)"\]\s*=\s*\{(.*)\}\s*,?\s*$')
_BASE_HEADER_RE = re.compile(r'itemBases\["([^"]+)"\]\s*=\s*\{')
_KV_STRING_RE = re.compile(r'\b([A-Za-z_]\w*)\s*=\s*"((?:\\.|[^"\\])*)"')
_KV_INT_RE = re.compile(r'\b([A-Za-z_]\w*)\s*=\s*(-?\d+)')
_KV_TABLE_RE = re.compile(r'\b([A-Za-z_]\w*)\s*=\s*\{([^}]*)\}')
_QUOTED_STR_RE = re.compile(r'"((?:\\.|[^"\\])*)"')
_RANGE_RE = re.compile(r"\((-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)\)")
_SIGN_RANGE_RE = re.compile(r"\(([+-]?\d+(?:\.\d+)?)\s*-\s*([+-]?\d+(?:\.\d+)?)\)")


def _unescape_lua_str(value: str) -> str:
    return (
        value.replace("\\n", "\n")
        .replace("\\t", "\t")
        .replace('\\"', '"')
        .replace("\\\\", "\\")
    )


def _norm_key(value: str) -> str:
    return re.sub(r"[\s_-]+", "", (value or "").strip().lower())


def _extract_positional_strings(table_body: str) -> list[str]:
    """Extract top-level positional string literals (mod stat lines) from a Lua table row."""
    lines: list[str] = []
    i = 0
    n = len(table_body)
    depth = 0
    while i < n:
        ch = table_body[i]
        if ch == "{":
            depth += 1
            i += 1
            continue
        if ch == "}":
            depth = max(0, depth - 1)
            i += 1
            continue
        if depth == 0 and ch == '"':
            # Skip if this string is the RHS of `key = "..."`
            j = i - 1
            while j >= 0 and table_body[j].isspace():
                j -= 1
            is_value = j >= 0 and table_body[j] == "="
            start = i + 1
            i += 1
            while i < n:
                if table_body[i] == "\\":
                    i += 2
                    continue
                if table_body[i] == '"':
                    break
                i += 1
            if not is_value:
                lines.append(_unescape_lua_str(table_body[start:i]))
            i += 1
            continue
        i += 1
    return lines


def _split_top_level_strings(inner: str) -> list[str]:
    return [_unescape_lua_str(m.group(1)) for m in _QUOTED_STR_RE.finditer(inner)]


def _split_top_level_ints(inner: str) -> list[int]:
    return [int(m.group(0)) for m in re.finditer(r"-?\d+", inner)]


def parse_bases_lua(text: str) -> list[dict[str, Any]]:
    """Parse one PoB2 ``Data/Bases/*.lua`` file into structured base records."""
    bases: list[dict[str, Any]] = []
    matches = list(_BASE_HEADER_RE.finditer(text))
    for idx, match in enumerate(matches):
        base_id = match.group(1)
        start = match.end()
        end = matches[idx + 1].start() if idx + 1 < len(matches) else len(text)
        block = text[start:end]

        name_m = re.search(r'\bname\s*=\s*"((?:\\.|[^"\\])*)"', block)
        type_m = re.search(r'\btype\s*=\s*"((?:\\.|[^"\\])*)"', block)
        if not name_m or not type_m:
            continue

        tags_m = re.search(r'\btags\s*=\s*\{([^}]*)\}', block)
        tags: list[str] = []
        if tags_m:
            tags = re.findall(r'\b([A-Za-z0-9_]+)\s*=\s*true\b', tags_m.group(1))

        imp_m = re.search(r'\bimplicit\s*=\s*"((?:\\.|[^"\\])*)"', block)
        implicit = _unescape_lua_str(imp_m.group(1)) if imp_m else ""

        req_level = 1
        req_m = re.search(r'\breq\s*=\s*\{([^}]*)\}', block)
        if req_m:
            lvl_m = re.search(r'\blevel\s*=\s*(\d+)', req_m.group(1))
            if lvl_m:
                req_level = int(lvl_m.group(1))

        sub_m = re.search(r'\bsubType\s*=\s*"((?:\\.|[^"\\])*)"', block)
        sub_type = _unescape_lua_str(sub_m.group(1)) if sub_m else ""

        base_type = _unescape_lua_str(type_m.group(1))
        slot_hint = _BASE_TYPE_SLOT_HINT.get(base_type.lower(), "")

        bases.append(
            {
                "id": base_id,
                "name": _unescape_lua_str(name_m.group(1)),
                "type": base_type,
                "sub_type": sub_type,
                "tags": sorted(set(tags)),
                "implicit": implicit,
                "req_level": req_level,
                "slot_hint": slot_hint,
            }
        )
    return bases


def parse_mods_lua(text: str, *, source: str = "item") -> dict[str, dict[str, Any]]:
    """Parse PoB2 ``Data/ModItem.lua`` or ``Data/ModItemExclusive.lua``."""
    mods: dict[str, dict[str, Any]] = {}
    for line in text.splitlines():
        m = _ENTRY_RE.match(line)
        if not m:
            continue
        mod_id, body = m.group(1), m.group(2)

        # Strip tradeHashes = { ... } subtree so nested tables don't pollute regex matches.
        th_idx = body.find("tradeHashes")
        core = body[:th_idx] if th_idx != -1 else body

        lines = [ln.strip() for ln in _extract_positional_strings(core) if ln.strip()]
        if not lines:
            continue

        str_kv = {k: _unescape_lua_str(v) for k, v in _KV_STRING_RE.findall(core)}
        int_kv = {k: int(v) for k, v in _KV_INT_RE.findall(core)}
        tbl_kv = {k: v for k, v in _KV_TABLE_RE.findall(core)}

        weight_keys = _split_top_level_strings(tbl_kv.get("weightKey", ""))
        weight_vals = _split_top_level_ints(tbl_kv.get("weightVal", ""))
        mod_tags = _split_top_level_strings(tbl_kv.get("modTags", ""))
        req_tags = _split_top_level_strings(tbl_kv.get("tags", ""))

        mod_type = str_kv.get("type", "")
        group = str_kv.get("group", mod_id)
        affix = str_kv.get("affix", "")
        level = int_kv.get("level", 1)

        mods[mod_id] = {
            "id": mod_id,
            "type": mod_type,
            "affix": affix,
            "lines": lines,
            "text": "\n".join(lines),
            "level": level,
            "group": group,
            "weight_keys": weight_keys,
            "weight_vals": weight_vals,
            "mod_tags": mod_tags,
            "tags": req_tags,
            "source": source,
        }
    return mods


def parse_essences_lua(text: str) -> list[dict[str, Any]]:
    """Parse PoB2 ``Data/Essence.lua``."""
    essences: list[dict[str, Any]] = []
    for line in text.splitlines():
        m = _ENTRY_RE.match(line)
        if not m:
            continue
        ess_id, body = m.group(1), m.group(2)

        name_m = re.search(r'\bname\s*=\s*"((?:\\.|[^"\\])*)"', body)
        type_m = re.search(r'\btype\s*=\s*"((?:\\.|[^"\\])*)"', body)
        tier_m = re.search(r'\btierLevel\s*=\s*(\d+)', body)
        mods_m = re.search(r'\bmods\s*=\s*\{([^}]*)\}', body)
        if not name_m or not mods_m:
            continue

        base_mods: dict[str, str] = {}
        for bm in re.finditer(r'\["([^"]+)"\]\s*=\s*"([^"]+)"', mods_m.group(1)):
            base_mods[bm.group(1)] = bm.group(2)

        if not base_mods:
            continue

        essences.append(
            {
                "id": ess_id,
                "name": _unescape_lua_str(name_m.group(1)),
                "type": _unescape_lua_str(type_m.group(1)) if type_m else "",
                "tier_level": int(tier_m.group(1)) if tier_m else 1,
                "mods": base_mods,
            }
        )
    return essences


def load_crafting_data_from_dir(data_dir: Path) -> dict[str, Any]:
    """Load bases, mods, exclusive mods, and essences from a PoB2 ``Data/`` directory."""
    if not data_dir.is_dir():
        return {
            "available": False,
            "bases": [],
            "bases_by_name": {},
            "mods": {},
            "exclusive_mods": {},
            "essences": [],
        }

    bases: list[dict[str, Any]] = []
    bases_dir = data_dir / "Bases"
    if bases_dir.is_dir():
        for lua_file in sorted(bases_dir.glob("*.lua")):
            if lua_file.name.lower() in SKIP_BASE_FILES:
                continue
            try:
                content = lua_file.read_text(encoding="utf-8", errors="replace")
                bases.extend(parse_bases_lua(content))
            except OSError:
                logger.debug("Could not read base file %s", lua_file, exc_info=True)

    # Deduplicate by lowercase base name while keeping order stable
    bases_by_name: dict[str, dict[str, Any]] = {}
    unique_bases: list[dict[str, Any]] = []
    for base in bases:
        key = base["name"].strip().lower()
        if key in bases_by_name:
            continue
        bases_by_name[key] = base
        unique_bases.append(base)
    unique_bases.sort(key=lambda b: (b["type"].lower(), b["req_level"], b["name"].lower()))

    item_mods: dict[str, dict[str, Any]] = {}
    mod_item_path = data_dir / "ModItem.lua"
    if mod_item_path.is_file():
        item_mods = parse_mods_lua(
            mod_item_path.read_text(encoding="utf-8", errors="replace"),
            source="item",
        )

    exclusive_mods: dict[str, dict[str, Any]] = {}
    mod_excl_path = data_dir / "ModItemExclusive.lua"
    if mod_excl_path.is_file():
        exclusive_mods = parse_mods_lua(
            mod_excl_path.read_text(encoding="utf-8", errors="replace"),
            source="exclusive",
        )

    essences: list[dict[str, Any]] = []
    essence_path = data_dir / "Essence.lua"
    if essence_path.is_file():
        essences = parse_essences_lua(
            essence_path.read_text(encoding="utf-8", errors="replace"),
        )

    available = bool(unique_bases and item_mods)
    return {
        "available": available,
        "bases": unique_bases,
        "bases_by_name": bases_by_name,
        "mods": item_mods,
        "exclusive_mods": exclusive_mods,
        "essences": essences,
    }


def _load_installed_crafting_data() -> dict[str, Any]:
    install = find_pob2_install()
    if not install:
        return load_crafting_data_from_dir(Path("__nonexistent_pob2_data__"))
    return load_crafting_data_from_dir(install / "Data")


_CRAFT_DATA = FollowsPob2(_load_installed_crafting_data)


def get_crafting_data() -> dict[str, Any]:
    return _CRAFT_DATA.get()


def list_craft_bases(data: dict[str, Any] | None = None) -> dict[str, Any]:
    """Return available craftable gear bases from local PoB2 data."""
    loaded = data if data is not None else get_crafting_data()
    if not loaded.get("available"):
        return {
            "available": False,
            "bases": [],
            "message": "Path of Building 2 data was not found. Install PoB2 to use offline crafting.",
        }
    return {
        "available": True,
        "bases": [
            {
                "id": b["id"],
                "name": b["name"],
                "type": b["type"],
                "sub_type": b.get("sub_type", ""),
                "implicit": b.get("implicit", ""),
                "req_level": b.get("req_level", 1),
                "slot_hint": b.get("slot_hint", ""),
            }
            for b in loaded["bases"]
        ],
    }


def _mod_weight_for_base(mod: dict[str, Any], base_tags: set[str]) -> int:
    """PoB2 weight rule: first matching key in weightKey determines the weight."""
    for key, val in zip(mod.get("weight_keys", []), mod.get("weight_vals", [])):
        if key in base_tags:
            return val
    return 0


def _public_mod(mod: dict[str, Any], tier: int | None = None, weight: int = 1) -> dict[str, Any]:
    out = {
        "id": mod["id"],
        "type": mod["type"],
        "affix": mod["affix"],
        "text": mod["text"],
        "lines": list(mod["lines"]),
        "level": mod["level"],
        "group": mod["group"],
        "mod_tags": list(mod.get("mod_tags", [])),
        "weight": weight,
        "source": mod.get("source", "item"),
    }
    if tier is not None:
        out["tier"] = tier
    return out


def _group_mods(mods: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Group eligible mods by family ``group`` and assign T1 = highest level."""
    buckets: dict[str, list[dict[str, Any]]] = {}
    for mod in mods:
        buckets.setdefault(mod["group"], []).append(mod)

    groups: list[dict[str, Any]] = []
    for group_name, entries in buckets.items():
        # Highest level first -> T1
        ordered = sorted(entries, key=lambda m: (m["level"], m["id"]), reverse=True)
        tiers = [_public_mod(m, tier=idx + 1, weight=m.get("weight", 1)) for idx, m in enumerate(ordered)]
        groups.append(
            {
                "group": group_name,
                "type": tiers[0]["type"],
                "mod_tags": tiers[0]["mod_tags"],
                "top_text": tiers[0]["text"],
                "max_level": tiers[0]["level"],
                "tiers": tiers,
            }
        )
    groups.sort(key=lambda g: (g["group"].lower()))
    return groups


def _find_essence_mod_id(essence: dict[str, Any], base_type: str) -> str | None:
    mods_map = essence.get("mods", {})
    if base_type in mods_map:
        return mods_map[base_type]
    target_norm = _norm_key(base_type)
    for k, mod_id in mods_map.items():
        if _norm_key(k) == target_norm:
            return mod_id
    return None


def _resolve_essence_mod(
    mod_id: str,
    item_mods: dict[str, dict[str, Any]],
    exclusive_mods: dict[str, dict[str, Any]],
) -> dict[str, Any] | None:
    mod = item_mods.get(mod_id) or exclusive_mods.get(mod_id)
    if not mod:
        return None
    resolved = dict(mod)
    if resolved.get("type") not in ("Prefix", "Suffix"):
        # Essence display/exclusive entries sometimes omit type; infer a safe default.
        resolved["type"] = "Prefix" if "Prefix" in mod_id else "Suffix"
    return _public_mod(resolved, tier=1, weight=1)


def get_mod_pool(
    base_name: str,
    ilvl: int = 82,
    *,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Return eligible prefixes, suffixes, essences, and omens for ``base_name`` at ``ilvl``."""
    loaded = data if data is not None else get_crafting_data()
    if not loaded.get("available"):
        return {
            "available": False,
            "base": None,
            "ilvl": ilvl,
            "prefixes": [],
            "suffixes": [],
            "essences": [],
            "omens": OMENS_CATALOG,
            "weight_note": WEIGHT_NOTE,
            "message": "Path of Building 2 data was not found.",
        }

    ilvl = max(1, min(100, int(ilvl)))
    base = loaded["bases_by_name"].get(base_name.strip().lower())
    if not base:
        return {
            "available": True,
            "base": None,
            "ilvl": ilvl,
            "prefixes": [],
            "suffixes": [],
            "essences": [],
            "omens": OMENS_CATALOG,
            "weight_note": WEIGHT_NOTE,
            "message": f"Base '{base_name}' was not found in PoB2 data.",
        }

    base_tags = set(base.get("tags", []))
    prefixes_raw: list[dict[str, Any]] = []
    suffixes_raw: list[dict[str, Any]] = []

    for mod in loaded["mods"].values():
        mod_type = mod.get("type")
        if mod_type not in ("Prefix", "Suffix"):
            continue
        if mod.get("level", 1) > ilvl:
            continue
        weight = _mod_weight_for_base(mod, base_tags)
        if weight <= 0:
            continue
        # Respect explicit mod-exclusion tags when present
        entry = dict(mod)
        entry["weight"] = weight
        if mod_type == "Prefix":
            prefixes_raw.append(entry)
        else:
            suffixes_raw.append(entry)

    prefix_groups = _group_mods(prefixes_raw)
    suffix_groups = _group_mods(suffixes_raw)

    essences_out: list[dict[str, Any]] = []
    for ess in loaded.get("essences", []):
        mod_id = _find_essence_mod_id(ess, base["type"])
        if not mod_id:
            continue
        resolved = _resolve_essence_mod(mod_id, loaded["mods"], loaded.get("exclusive_mods", {}))
        if not resolved:
            continue
        essences_out.append(
            {
                "id": ess["id"],
                "name": ess["name"],
                "type": ess["type"],
                "tier_level": ess["tier_level"],
                "mod_id": mod_id,
                "mod": resolved,
            }
        )
    essences_out.sort(key=lambda e: (e["tier_level"], e["name"].lower()))

    return {
        "available": True,
        "base": {
            "id": base["id"],
            "name": base["name"],
            "type": base["type"],
            "sub_type": base.get("sub_type", ""),
            "tags": base.get("tags", []),
            "implicit": base.get("implicit", ""),
            "req_level": base.get("req_level", 1),
            "slot_hint": base.get("slot_hint", ""),
        },
        "ilvl": ilvl,
        "prefixes": prefix_groups,
        "suffixes": suffix_groups,
        "essences": essences_out,
        "omens": OMENS_CATALOG,
        "weight_note": WEIGHT_NOTE,
    }


def _flat_eligible_mods(pool: dict[str, Any]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    prefixes = [t for g in pool.get("prefixes", []) for t in g.get("tiers", [])]
    suffixes = [t for g in pool.get("suffixes", []) for t in g.get("tiers", [])]
    return prefixes, suffixes


def _normalize_state(state: dict[str, Any]) -> dict[str, Any]:
    s = copy.deepcopy(state) if state else {}
    s.setdefault("base_name", "")
    s["ilvl"] = max(1, min(100, int(s.get("ilvl", 82))))
    s["quality"] = max(0, min(30, int(s.get("quality", 20))))
    rarity = str(s.get("rarity", "normal")).lower()
    s["rarity"] = rarity if rarity in ("normal", "magic", "rare") else "normal"
    s["prefixes"] = list(s.get("prefixes") or [])
    s["suffixes"] = list(s.get("suffixes") or [])
    s["fractured_ids"] = list(s.get("fractured_ids") or [])
    s["history"] = list(s.get("history") or [])
    return s


def _max_affixes_per_side(rarity: str) -> int:
    if rarity == "normal":
        return 0
    if rarity == "magic":
        return 1
    return 3


def _existing_groups(state: dict[str, Any]) -> set[str]:
    return {
        m["group"]
        for m in [*state.get("prefixes", []), *state.get("suffixes", [])]
        if m.get("group")
    }


def _existing_mod_tags(state: dict[str, Any]) -> set[str]:
    tags: set[str] = set()
    for m in [*state.get("prefixes", []), *state.get("suffixes", [])]:
        for t in m.get("mod_tags") or []:
            tags.add(t)
    return tags


def _filter_candidates(
    pool: dict[str, Any],
    state: dict[str, Any],
    *,
    action: str,
    tier: str = "normal",
    omens: set[str] | None = None,
    min_ilvl: int = 1,
    allow_prefix: bool | None = None,
    allow_suffix: bool | None = None,
) -> list[dict[str, Any]]:
    active_omens = omens or set()
    prefixes, suffixes = _flat_eligible_mods(pool)
    used_groups = _existing_groups(state)

    max_side = _max_affixes_per_side(state["rarity"])
    if action in ("transmute", "alchemy"):
        max_side = 1 if action == "transmute" else 3
    elif action == "regal":
        max_side = 3

    can_p = len(state["prefixes"]) < max_side if allow_prefix is None else (allow_prefix and len(state["prefixes"]) < max_side)
    can_s = len(state["suffixes"]) < max_side if allow_suffix is None else (allow_suffix and len(state["suffixes"]) < max_side)

    if action == "exalt":
        if "omen_sinistral_exaltation" in active_omens and "omen_dextral_exaltation" not in active_omens:
            can_s = False
        elif "omen_dextral_exaltation" in active_omens and "omen_sinistral_exaltation" not in active_omens:
            can_p = False
    elif action == "desecrate":
        if "omen_sinistral_necromancy" in active_omens and "omen_dextral_necromancy" not in active_omens:
            can_s = False
        elif "omen_dextral_necromancy" in active_omens and "omen_sinistral_necromancy" not in active_omens:
            can_p = False

    candidates: list[dict[str, Any]] = []
    if can_p:
        candidates.extend(m for m in prefixes if m["group"] not in used_groups)
    if can_s:
        candidates.extend(m for m in suffixes if m["group"] not in used_groups)

    # Homogenising Exaltation: require at least one shared modTag with existing mods.
    if action == "exalt" and "omen_homogenising_exaltation" in active_omens:
        item_tags = _existing_mod_tags(state)
        if item_tags:
            tagged = [m for m in candidates if item_tags.intersection(m.get("mod_tags") or [])]
            if tagged:
                candidates = tagged

    # Currency tier floor (Normal/Greater/Perfect)
    floor = max(int(min_ilvl or 1), TIER_MIN_ILVL.get(tier, 1))
    if floor > 1:
        floored = [m for m in candidates if m.get("level", 1) >= floor]
        if floored:
            candidates = floored

    return candidates


def _weighted_choice(candidates: list[dict[str, Any]], rng: random.Random) -> dict[str, Any]:
    weights = [max(1, int(m.get("weight", 1))) for m in candidates]
    return rng.choices(candidates, weights=weights, k=1)[0]


def _add_affix(state: dict[str, Any], mod: dict[str, Any]) -> None:
    entry = copy.deepcopy(mod)
    if entry.get("type") == "Prefix":
        state["prefixes"].append(entry)
    else:
        state["suffixes"].append(entry)


def _removable_mods(state: dict[str, Any], side: str | None = None) -> list[dict[str, Any]]:
    fractured = set(state.get("fractured_ids", []))
    pool: list[dict[str, Any]] = []
    if side in (None, "Prefix"):
        pool.extend(m for m in state["prefixes"] if m["id"] not in fractured)
    if side in (None, "Suffix"):
        pool.extend(m for m in state["suffixes"] if m["id"] not in fractured)
    return pool


def _remove_mod_by_id(state: dict[str, Any], mod_id: str) -> dict[str, Any] | None:
    for side in ("prefixes", "suffixes"):
        for idx, m in enumerate(state[side]):
            if m["id"] == mod_id:
                return state[side].pop(idx)
    return None


def _log(state: dict[str, Any], msg: str) -> None:
    state["history"].append(msg)
    if len(state["history"]) > 40:
        state["history"] = state["history"][-40:]


def _fmt_mod_short(mod: dict[str, Any]) -> str:
    tier = f"T{mod['tier']} " if mod.get("tier") else ""
    text = mod["text"].replace("\n", " / ")
    return f"[{tier}{mod['type'][0]}] {text}"


def apply_craft_step(
    state: dict[str, Any],
    action: str,
    *,
    tier: str = "normal",
    omens: list[str] | None = None,
    essence_id: str | None = None,
    mod_id: str | None = None,
    rng: random.Random | None = None,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Apply a single crafting action to ``state`` and return ``{ok, state, message}``."""
    rng = rng or random.Random()
    s = _normalize_state(state)
    action = (action or "").strip().lower()
    tier = (tier or "normal").strip().lower()
    if tier not in TIER_MIN_ILVL:
        tier = "normal"
    active_omens = {o for o in (omens or []) if o in _OMEN_IDS}

    if action == "reset":
        s["rarity"] = "normal"
        s["prefixes"] = []
        s["suffixes"] = []
        s["fractured_ids"] = []
        s["history"] = ["Reset item to Normal."]
        return {"ok": True, "state": s, "message": "Item reset to Normal."}

    pool = get_mod_pool(s["base_name"], s["ilvl"], data=data)
    if not pool.get("available") or not pool.get("base"):
        return {
            "ok": False,
            "state": s,
            "message": pool.get("message") or "Mod pool is unavailable for this base.",
        }

    all_p, all_s = _flat_eligible_mods(pool)
    mods_by_id = {m["id"]: m for m in [*all_p, *all_s]}

    if action == "add_mod":
        if not mod_id:
            return {"ok": False, "state": s, "message": "No modifier id provided."}
        mod = mods_by_id.get(mod_id)
        if not mod:
            return {"ok": False, "state": s, "message": f"Modifier '{mod_id}' is not eligible on this base/iLvl."}
        if mod["group"] in _existing_groups(s):
            return {"ok": False, "state": s, "message": f"Group '{mod['group']}' is already on the item."}
        side_list = s["prefixes"] if mod["type"] == "Prefix" else s["suffixes"]
        if s["rarity"] == "normal":
            s["rarity"] = "rare"
        elif s["rarity"] == "magic" and len(side_list) >= 1:
            s["rarity"] = "rare"
        if len(side_list) >= 3:
            return {"ok": False, "state": s, "message": f"No open {mod['type']} slots (3/3)."}
        _add_affix(s, mod)
        msg = f"Added {_fmt_mod_short(mod)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "remove_mod":
        if not mod_id:
            return {"ok": False, "state": s, "message": "No modifier id provided."}
        if mod_id in s["fractured_ids"]:
            return {"ok": False, "state": s, "message": "Cannot remove a fractured modifier."}
        removed = _remove_mod_by_id(s, mod_id)
        if not removed:
            return {"ok": False, "state": s, "message": "Modifier not found on item."}
        if not s["prefixes"] and not s["suffixes"]:
            s["rarity"] = "normal"
        msg = f"Removed {_fmt_mod_short(removed)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "transmute":
        if s["rarity"] != "normal":
            return {"ok": False, "state": s, "message": "Orb of Transmutation requires a Normal item."}
        s["rarity"] = "magic"
        cands = _filter_candidates(pool, s, action="transmute", tier=tier, omens=active_omens)
        if not cands:
            return {"ok": False, "state": s, "message": "No eligible modifiers to roll."}
        added = _weighted_choice(cands, rng)
        _add_affix(s, added)
        msg = f"Transmute ({tier}): added {_fmt_mod_short(added)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "augment":
        if s["rarity"] != "magic":
            return {"ok": False, "state": s, "message": "Orb of Augmentation requires a Magic item."}
        if len(s["prefixes"]) >= 1 and len(s["suffixes"]) >= 1:
            return {"ok": False, "state": s, "message": "Magic item already has 1 Prefix and 1 Suffix."}
        cands = _filter_candidates(pool, s, action="augment", tier=tier, omens=active_omens)
        if not cands:
            return {"ok": False, "state": s, "message": "No eligible modifiers to add."}
        added = _weighted_choice(cands, rng)
        _add_affix(s, added)
        msg = f"Augment ({tier}): added {_fmt_mod_short(added)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "regal":
        if s["rarity"] != "magic":
            return {"ok": False, "state": s, "message": "Regal Orb requires a Magic item."}
        s["rarity"] = "rare"
        cands = _filter_candidates(pool, s, action="regal", tier=tier, omens=active_omens)
        if not cands:
            return {"ok": False, "state": s, "message": "No eligible modifiers to roll."}
        added = _weighted_choice(cands, rng)
        _add_affix(s, added)
        msg = f"Regal ({tier}): upgraded to Rare, added {_fmt_mod_short(added)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "alchemy":
        if s["rarity"] != "normal":
            return {"ok": False, "state": s, "message": "Orb of Alchemy requires a Normal item."}
        s["rarity"] = "rare"
        target_count = rng.choice([4, 4, 5, 6])
        added_msgs: list[str] = []
        for _ in range(target_count):
            cands = _filter_candidates(pool, s, action="alchemy", tier=tier, omens=active_omens)
            if not cands:
                break
            pick = _weighted_choice(cands, rng)
            _add_affix(s, pick)
            added_msgs.append(_fmt_mod_short(pick))
        msg = f"Alchemy ({tier}): rolled {len(added_msgs)} mods"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "exalt":
        if s["rarity"] != "rare":
            return {"ok": False, "state": s, "message": "Exalted Orb requires a Rare item."}
        if len(s["prefixes"]) >= 3 and len(s["suffixes"]) >= 3:
            return {"ok": False, "state": s, "message": "Item already has 6 modifiers (3P / 3S)."}
        rolls = 2 if "omen_greater_exaltation" in active_omens else 1
        added_list: list[str] = []
        for _ in range(rolls):
            cands = _filter_candidates(pool, s, action="exalt", tier=tier, omens=active_omens)
            if not cands:
                break
            pick = _weighted_choice(cands, rng)
            _add_affix(s, pick)
            added_list.append(_fmt_mod_short(pick))
        if not added_list:
            return {"ok": False, "state": s, "message": "No eligible modifiers match the active Exalt constraints."}
        msg = f"Exalt ({tier}): added " + " + ".join(added_list)
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "chaos":
        if s["rarity"] != "rare":
            return {"ok": False, "state": s, "message": "Chaos Orb requires a Rare item."}
        side_filter: str | None = None
        if "omen_sinistral_erasure" in active_omens and "omen_dextral_erasure" not in active_omens:
            side_filter = "Prefix"
        elif "omen_dextral_erasure" in active_omens and "omen_sinistral_erasure" not in active_omens:
            side_filter = "Suffix"
        removable = _removable_mods(s, side=side_filter)
        if not removable:
            return {"ok": False, "state": s, "message": "No removable non-fractured modifier matches the active Chaos omen."}
        if "omen_whittling" in active_omens:
            min_lvl = min(m.get("level", 1) for m in removable)
            lowest = [m for m in removable if m.get("level", 1) == min_lvl]
            victim = rng.choice(lowest)
        else:
            victim = rng.choice(removable)
        _remove_mod_by_id(s, victim["id"])
        cands = _filter_candidates(pool, s, action="chaos", tier=tier, omens=active_omens)
        if not cands:
            # Roll back if somehow no replacement exists
            _add_affix(s, victim)
            return {"ok": False, "state": s, "message": "No eligible replacement modifier found."}
        replacement = _weighted_choice(cands, rng)
        _add_affix(s, replacement)
        msg = f"Chaos ({tier}): -{_fmt_mod_short(victim)} → +{_fmt_mod_short(replacement)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "annul":
        if s["rarity"] == "normal":
            return {"ok": False, "state": s, "message": "Orb of Annulment requires a Magic or Rare item."}
        side_filter = None
        if "omen_sinistral_annulment" in active_omens and "omen_dextral_annulment" not in active_omens:
            side_filter = "Prefix"
        elif "omen_dextral_annulment" in active_omens and "omen_sinistral_annulment" not in active_omens:
            side_filter = "Suffix"
        removable = _removable_mods(s, side=side_filter)
        if not removable:
            return {"ok": False, "state": s, "message": "No removable non-fractured modifier matches the active Annul omen."}
        victim = rng.choice(removable)
        _remove_mod_by_id(s, victim["id"])
        msg = f"Annul: removed {_fmt_mod_short(victim)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "fracture":
        if s["fractured_ids"]:
            return {"ok": False, "state": s, "message": "Item already has a fractured modifier."}
        all_mods = [*s["prefixes"], *s["suffixes"]]
        if len(all_mods) < 4:
            return {"ok": False, "state": s, "message": "Fracturing Orb requires at least 4 modifiers on a Rare item."}
        target = rng.choice(all_mods)
        s["fractured_ids"].append(target["id"])
        msg = f"Fractured: locked {_fmt_mod_short(target)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "essence":
        if not essence_id:
            return {"ok": False, "state": s, "message": "Select an Essence first."}
        ess = next((e for e in pool.get("essences", []) if e["id"] == essence_id), None)
        if not ess:
            return {"ok": False, "state": s, "message": "Selected Essence does not apply to this item base."}
        ess_mod = ess["mod"]
        if ess_mod["group"] in _existing_groups(s):
            return {"ok": False, "state": s, "message": f"Essence modifier group '{ess_mod['group']}' is already on the item."}
        is_perfect = "perfect" in ess["name"].lower()
        if s["rarity"] == "normal":
            s["rarity"] = "rare"
            _add_affix(s, ess_mod)
            msg = f"{ess['name']}: upgraded to Rare with {_fmt_mod_short(ess_mod)}"
            _log(s, msg)
            return {"ok": True, "state": s, "message": msg}
        if s["rarity"] == "magic":
            s["rarity"] = "rare"
            side_list = s["prefixes"] if ess_mod["type"] == "Prefix" else s["suffixes"]
            if len(side_list) >= 3:
                return {"ok": False, "state": s, "message": f"No open {ess_mod['type']} slot for Essence."}
            _add_affix(s, ess_mod)
            msg = f"{ess['name']}: upgraded to Rare with {_fmt_mod_short(ess_mod)}"
            _log(s, msg)
            return {"ok": True, "state": s, "message": msg}
        # Rare item: Perfect/Corrupted Essence replaces a random non-fractured mod; standard requires an open slot or replaces if full.
        removed_msg = ""
        side_list = s["prefixes"] if ess_mod["type"] == "Prefix" else s["suffixes"]
        if is_perfect or len(side_list) >= 3:
            side_filter = ess_mod["type"] if len(side_list) >= 3 else None
            removable = _removable_mods(s, side=side_filter)
            if not removable:
                return {"ok": False, "state": s, "message": "No removable non-fractured modifier available for Essence."}
            victim = rng.choice(removable)
            _remove_mod_by_id(s, victim["id"])
            removed_msg = f" (removed {_fmt_mod_short(victim)})"
        _add_affix(s, ess_mod)
        msg = f"{ess['name']}: added {_fmt_mod_short(ess_mod)}{removed_msg}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    if action == "desecrate":
        if s["rarity"] == "normal":
            s["rarity"] = "rare"
        cands = _filter_candidates(pool, s, action="desecrate", tier=tier, omens=active_omens)
        if not cands:
            return {"ok": False, "state": s, "message": "No open slot or eligible modifier for Desecrate."}
        pick = _weighted_choice(cands, rng)
        _add_affix(s, pick)
        msg = f"Desecrate ({tier}): added {_fmt_mod_short(pick)}"
        _log(s, msg)
        return {"ok": True, "state": s, "message": msg}

    return {"ok": False, "state": s, "message": f"Unknown crafting action '{action}'."}


def _attempts_for_confidence(p_hit: float, confidence: float) -> int | None:
    if p_hit <= 0:
        return None
    if p_hit >= 1:
        return 1
    return int(math.ceil(math.log(1.0 - confidence) / math.log(1.0 - p_hit)))


def calculate_craft_odds(
    state: dict[str, Any],
    action: str,
    target_groups: list[dict[str, Any]],
    *,
    min_ilvl: int = 1,
    tier: str = "normal",
    omens: list[str] | None = None,
    essence_id: str | None = None,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Calculate hit probability and expected attempts for desired target mod groups."""
    s = _normalize_state(state)
    action = (action or "exalt").strip().lower()
    tier = (tier or "normal").strip().lower()
    active_omens = {o for o in (omens or []) if o in _OMEN_IDS}

    pool = get_mod_pool(s["base_name"], s["ilvl"], data=data)
    if not pool.get("available") or not pool.get("base"):
        return {
            "ok": False,
            "matching_count": 0,
            "pool_count": 0,
            "p_hit": 0.0,
            "expected_attempts": None,
            "attempts_50": None,
            "attempts_90": None,
            "weight_note": WEIGHT_NOTE,
            "message": pool.get("message") or "Mod pool unavailable.",
        }

    # Normalized target lookup: group -> min_level
    targets: dict[str, int] = {}
    for entry in target_groups or []:
        grp = str(entry.get("group") or "").strip()
        if not grp:
            continue
        lvl = int(entry.get("min_level") or 1)
        if grp not in targets or lvl < targets[grp]:
            targets[grp] = lvl

    if not targets:
        return {
            "ok": True,
            "matching_count": 0,
            "pool_count": 0,
            "p_hit": 0.0,
            "expected_attempts": None,
            "attempts_50": None,
            "attempts_90": None,
            "weight_note": WEIGHT_NOTE,
            "message": "Select one or more target mod groups.",
        }

    if action == "essence":
        ess = next((e for e in pool.get("essences", []) if e["id"] == essence_id), None)
        if not ess:
            return {
                "ok": False,
                "matching_count": 0,
                "pool_count": 0,
                "p_hit": 0.0,
                "expected_attempts": None,
                "attempts_50": None,
                "attempts_90": None,
                "weight_note": WEIGHT_NOTE,
                "message": "Select an applicable Essence to check guaranteed odds.",
            }
        mod = ess["mod"]
        grp = mod["group"]
        guaranteed = grp in targets and mod.get("level", 1) >= targets[grp]
        p_hit = 1.0 if guaranteed else 0.0
        return {
            "ok": True,
            "matching_count": 1 if guaranteed else 0,
            "pool_count": 1,
            "p_hit": p_hit,
            "expected_attempts": 1.0 if guaranteed else None,
            "attempts_50": 1 if guaranteed else None,
            "attempts_90": 1 if guaranteed else None,
            "weight_note": "Guaranteed by Essence",
            "message": "Guaranteed hit." if guaranteed else "This Essence does not grant a selected target group.",
        }

    candidates = _filter_candidates(
        pool,
        s,
        action=action,
        tier=tier,
        omens=active_omens,
        min_ilvl=min_ilvl,
    )
    pool_count = len(candidates)
    if pool_count == 0:
        return {
            "ok": True,
            "matching_count": 0,
            "pool_count": 0,
            "p_hit": 0.0,
            "expected_attempts": None,
            "attempts_50": None,
            "attempts_90": None,
            "weight_note": WEIGHT_NOTE,
            "message": "No eligible modifiers left under the current constraints.",
        }

    matching = [
        m
        for m in candidates
        if m["group"] in targets and m.get("level", 1) >= targets[m["group"]]
    ]
    matching_count = len(matching)

    total_w = sum(max(1, int(m.get("weight", 1))) for m in candidates)
    match_w = sum(max(1, int(m.get("weight", 1))) for m in matching)
    p1 = match_w / total_w if total_w > 0 else 0.0

    # Account for Omen of Greater Exaltation (2 rolls without replacement when space permits).
    open_slots = (3 - len(s["prefixes"])) + (3 - len(s["suffixes"]))
    if action == "exalt" and "omen_sinistral_exaltation" in active_omens and "omen_dextral_exaltation" not in active_omens:
        open_slots = 3 - len(s["prefixes"])
    elif action == "exalt" and "omen_dextral_exaltation" in active_omens and "omen_sinistral_exaltation" not in active_omens:
        open_slots = 3 - len(s["suffixes"])

    if action == "exalt" and "omen_greater_exaltation" in active_omens and open_slots >= 2 and pool_count >= 2:
        p_miss_second = (pool_count - 1 - matching_count) / (pool_count - 1) if matching_count < pool_count - 1 else 0.0
        p_miss = (1.0 - p1) * max(0.0, min(1.0, p_miss_second))
        p_hit = max(0.0, min(1.0, 1.0 - p_miss))
    else:
        p_hit = max(0.0, min(1.0, p1))

    expected = round(1.0 / p_hit, 1) if p_hit > 0 else None
    return {
        "ok": True,
        "matching_count": matching_count,
        "pool_count": pool_count,
        "p_hit": round(p_hit, 6),
        "expected_attempts": expected,
        "attempts_50": _attempts_for_confidence(p_hit, 0.5),
        "attempts_90": _attempts_for_confidence(p_hit, 0.9),
        "weight_note": WEIGHT_NOTE,
    }


def concretize_mod_line(line: str) -> str:
    """Replace ``(min-max)`` ranges with rounded midpoint values for PoB2 parsing."""
    def _mid(match: re.Match[str]) -> str:
        a = float(match.group(1))
        b = float(match.group(2))
        mid = (a + b) / 2.0
        if abs(a - round(a)) < 1e-6 and abs(b - round(b)) < 1e-6:
            return str(int(round(mid)))
        return f"{mid:.1f}".rstrip("0").rstrip(".")

    return _RANGE_RE.sub(_mid, line)


def format_crafted_item_text(state: dict[str, Any], implicit: str = "") -> tuple[str, list[str]]:
    """Build PoB2-compatible item text and concrete explicit mod lines from ``state``."""
    s = _normalize_state(state)
    mod_lines: list[str] = []
    for mod in [*s["prefixes"], *s["suffixes"]]:
        for raw_line in mod.get("lines") or str(mod.get("text", "")).splitlines():
            clean = raw_line.strip()
            if clean:
                mod_lines.append(concretize_mod_line(clean))

    imp_lines = [concretize_mod_line(ln.strip()) for ln in (implicit or "").splitlines() if ln.strip()]
    rarity = s["rarity"].upper()
    header = [f"Rarity: {rarity}"]
    if rarity == "RARE":
        header.append("Crafted Item")
    header.append(s["base_name"])
    if s.get("quality"):
        header.append(f"Quality: {s['quality']}")
    header.append(f"Implicits: {len(imp_lines)}")
    text = "\n".join([*header, *imp_lines, *mod_lines])
    return text, mod_lines


def evaluate_crafted_item(
    build_xml: str,
    engine: Any,
    state: dict[str, Any],
    *,
    slot: str | None = None,
    data: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Measure the exact DPS/EHP impact of a crafted item against the loaded PoB2 build."""
    s = _normalize_state(state)
    loaded = data if data is not None else get_crafting_data()
    base = loaded.get("bases_by_name", {}).get(s["base_name"].strip().lower()) if loaded.get("available") else None
    implicit = base.get("implicit", "") if base else ""
    item_text, mod_lines = format_crafted_item_text(s, implicit=implicit)

    if not mod_lines:
        return {
            "ok": False,
            "error": "no_mods",
            "item_text": item_text,
            "message": "Add at least one modifier to test this item in PoB2.",
        }

    eval_slot = slot or (base.get("slot_hint") if base else None) or None
    trial = try_item(
        build_xml,
        engine,
        base=s["base_name"],
        mods=mod_lines,
        slot=eval_slot,
        name="Crafted Item",
        rarity=s["rarity"],
        quality=s.get("quality", 20),
    )
    return {
        **trial,
        "item_text": item_text,
        "tested_mods": mod_lines,
    }
