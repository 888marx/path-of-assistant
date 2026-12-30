"""Synthesize a full Path of Building 2 build XML, share code, and calculated stats from a guide stage."""

from __future__ import annotations

import base64
import functools
import re
import xml.etree.ElementTree as ET
import zlib
from pathlib import Path
from typing import Any

from app.build_guide import _MOD_LINE, _entry_for_level, build_level, guide_view
from app.passive_tree import get_passive_tree
from app.pob_engine import find_pob2_install
from app.pob_parser import parse_pob_xml

_POB_SLOT_NAMES: dict[str, str] = {
    "mainHand": "Weapon 1",
    "offHand": "Weapon 2",
    "helmet": "Helmet",
    "body": "Body Armour",
    "gloves": "Gloves",
    "boots": "Boots",
    "amulet": "Amulet",
    "belt": "Belt",
    "leftRing": "Ring 1",
    "rightRing": "Ring 2",
    "flask1": "Flask 1",
    "flask2": "Flask 2",
}

_SLOT_ORDER = list(_POB_SLOT_NAMES.keys())

_BLOCK_RE = re.compile(r"\[\[(.*?)\]\]", re.S)
_RANGE_RE = re.compile(r"\((-?\d+(?:\.\d+)?)\s*-\s*(-?\d+(?:\.\d+)?)\)")
_VERSION_TAG_RE = re.compile(r"\{version:([^}]+)\}")
_BRACE_TAG_RE = re.compile(r"\{[^}]*\}")
_BASE_BLOCK_RE = re.compile(r'itemBases\["[^"]+"\]\s*=\s*\{(.*?)\n\}', re.S)
_BASE_NAME_RE = re.compile(r'^\s*name\s*=\s*"([^"]+)"', re.M)
_BASE_TYPE_RE = re.compile(r'^\s*type\s*=\s*"([^"]+)"', re.M)
_BASE_SUBTYPE_RE = re.compile(r'^\s*subType\s*=\s*"([^"]+)"', re.M)
_GEM_ENTRY_RE = re.compile(
    r'\["([^"]+)"\]\s*=\s*\{(.*?)\n\t\},',
    re.S,
)
_GEM_FIELD_RE = re.compile(
    r'^\s*(name|gameId|grantedEffectId|variantId|additionalStatSet1|gemType|tagString)\s*=\s*"([^"]*)"',
    re.M,
)

# Standard PoE 2 endgame campaign quest reward passive nodes (omitted from .build exports).
# 14354 (+30 Spirit), 46213 (+30 Spirit), 55625 (+40 Spirit), 17386 (+20 Life),
# 48343 (5% inc Life), 9654 (5% inc Mana), 34570 (+10% Cold Res), 49123 (+10% Fire Res).
_ENDGAME_QUEST_NODES = (
    "14354",
    "46213",
    "55625",
    "17386",
    "48343",
    "9654",
    "34570",
    "49123",
)

_POISON_SUPPORT_KEYWORDS = (
    "poison",
    "plague",
    "corrosion",
    "tacati",
    "arakaali",
    "swift affliction",
    "wither",
)

_ABSTRACT_PRIORITY_RE = re.compile(
    r"\b(priority|stat priority|optional|if possible|look for|whatever)\b",
    re.I,
)
_CONCRETE_MOD_START_RE = re.compile(
    r"^(?:[+-]?\d|Adds\b|Gain\b|Gains\b|Leeches\b|Bow Attacks\b|Attacks\b|Spells\b|"
    r"Socketed\b|Trigger\b|Allocates\b|Regenerate\b|Recover\b|Enemies\b|Grants\b)",
    re.I,
)


def _norm_key(text: str) -> str:
    return re.sub(r"[^a-z0-9]+", " ", (text or "").lower().replace("'", "")).strip()


def _mid_roll(match: re.Match[str]) -> str:
    low = float(match.group(1))
    high = float(match.group(2))
    mid = (low + high) / 2.0
    if float(match.group(1)).is_integer() and float(match.group(2)).is_integer():
        return str(int(round(mid)))
    return f"{mid:.1f}".rstrip("0").rstrip(".")


def _clean_unique_block(raw_block: str) -> tuple[str, str] | None:
    lines = [ln.strip() for ln in raw_block.strip().splitlines() if ln.strip()]
    if len(lines) < 2:
        return None
    name = lines[0]

    # Identify highest declared version index (1-based) so legacy bases/mods are excluded.
    versions_found = [ln for ln in lines[1:] if ln.startswith("Version:")]
    latest_ver = len(versions_found) if versions_found else 0

    def _keep_line(ln: str) -> bool:
        vm = _VERSION_TAG_RE.search(ln)
        if vm and latest_ver > 0:
            allowed = {int(x) for x in re.findall(r"\d+", vm.group(1))}
            if allowed and latest_ver not in allowed:
                return False
        if "{variant:" in ln:
            vm2 = re.search(r"\{variant:([^}]+)\}", ln)
            if vm2 and "1" not in re.findall(r"\d+", vm2.group(1)):
                return False
        return True

    metadata_prefixes = (
        "Version:",
        "League:",
        "Source:",
        "Variant:",
        "Selected Variant:",
        "Has Alt Variant:",
        "Alt Variant",
        "Limited to:",
        "Requires ",
    )

    base = ""
    body_lines: list[str] = []
    implicits_count = 0
    saw_implicits = False

    for ln in lines[1:]:
        if ln.startswith(metadata_prefixes):
            continue
        if ln.startswith("Implicits:"):
            m = re.search(r"\d+", ln)
            implicits_count = int(m.group(0)) if m else 0
            saw_implicits = True
            continue
        if not _keep_line(ln):
            continue
        cleaned = _BRACE_TAG_RE.sub("", ln).strip()
        if not cleaned or cleaned.startswith("Grants Skill:"):
            continue
        if not base and not saw_implicits:
            base = cleaned
            continue
        cleaned = _RANGE_RE.sub(_mid_roll, cleaned)
        body_lines.append(cleaned)

    if not base:
        return None
    if saw_implicits and implicits_count > len(body_lines):
        implicits_count = len(body_lines)
    header = ["Rarity: UNIQUE", name, base, f"Implicits: {implicits_count}"]
    return name, "\n".join(header + body_lines)


@functools.lru_cache(maxsize=2)
def _load_pob_uniques_cached(install_str: str) -> dict[str, str]:
    out: dict[str, str] = {}
    uniques_dir = Path(install_str) / "Data" / "Uniques"
    if not uniques_dir.is_dir():
        return out
    for lua_file in sorted(uniques_dir.glob("*.lua")):
        try:
            text = lua_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for raw_block in _BLOCK_RE.findall(text):
            parsed = _clean_unique_block(raw_block)
            if parsed:
                name, item_text = parsed
                out.setdefault(_norm_key(name), item_text)
    return out


def _load_pob_uniques() -> dict[str, str]:
    install = find_pob2_install()
    return _load_pob_uniques_cached(str(install)) if install else {}


@functools.lru_cache(maxsize=2)
def _load_pob_bases_cached(install_str: str) -> dict[str, dict[str, str]]:
    out: dict[str, dict[str, str]] = {}
    bases_dir = Path(install_str) / "Data" / "Bases"
    if not bases_dir.is_dir():
        return out
    for lua_file in sorted(bases_dir.glob("*.lua")):
        try:
            text = lua_file.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        for blk in _BASE_BLOCK_RE.findall(text):
            nm = _BASE_NAME_RE.search(blk)
            tp = _BASE_TYPE_RE.search(blk)
            if not nm:
                continue
            sub = _BASE_SUBTYPE_RE.search(blk)
            name = nm.group(1)
            out.setdefault(
                _norm_key(name),
                {
                    "name": name,
                    "type": tp.group(1) if tp else "",
                    "subType": sub.group(1) if sub else "",
                },
            )
    return out


def _load_pob_bases() -> dict[str, dict[str, str]]:
    install = find_pob2_install()
    return _load_pob_bases_cached(str(install)) if install else {}


@functools.lru_cache(maxsize=2)
def _load_pob_gems_cached(install_str: str) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    by_name: dict[str, dict[str, Any]] = {}
    by_id: dict[str, dict[str, Any]] = {}
    gems_file = Path(install_str) / "Data" / "Gems.lua"
    if not gems_file.is_file():
        return by_name, by_id
    try:
        text = gems_file.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return by_name, by_id
    for key, body in _GEM_ENTRY_RE.findall(text):
        fields = {k: v for k, v in _GEM_FIELD_RE.findall(body)}
        name = fields.get("name")
        if not name:
            continue
        game_id = fields.get("gameId") or key
        tail = game_id.rsplit("/", 1)[-1]
        entry = {
            "name": name,
            "gameId": game_id,
            "grantedEffectId": fields.get("grantedEffectId") or "",
            "variantId": fields.get("variantId") or "",
            "additionalStatSet1": fields.get("additionalStatSet1") or "",
            "isSupport": "support" in tail.lower() or "support" in fields.get("gemType", "").lower(),
        }
        by_name.setdefault(name.lower(), entry)
        by_id.setdefault(tail.lower(), entry)
    return by_name, by_id


def _load_pob_gems() -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    install = find_pob2_install()
    return _load_pob_gems_cached(str(install)) if install else ({}, {})


def _match_base_type(slot: str, hint_text: str, notes_text: str) -> str:
    bases = _load_pob_bases()
    combined = f"{hint_text} {notes_text}".lower()
    if hint_text and bases:
        norm = _norm_key(hint_text)
        if norm in bases:
            return bases[norm]["name"]
        # Substring match preferring longest real base name inside the guide text
        candidates = [
            info["name"]
            for key, info in bases.items()
            if len(key) >= 5 and key in norm
        ]
        if candidates:
            return max(candidates, key=len)

    # Sensible PoE 2 endgame fallback bases by slot and stat hint
    if slot == "mainHand":
        if "crossbow" in combined:
            return "Dyad Crossbow"
        if "quarterstaff" in combined:
            return "Gothic Quarterstaff"
        if "staff" in combined:
            return "Chiming Staff"
        if "wand" in combined:
            return "Attuned Wand"
        if "spear" in combined:
            return "Akoyan Spear"
        if "mace" in combined:
            return "Runic Mace"
        if "sceptre" in combined:
            return "Rattling Sceptre"
        return "Warmonger Bow"
    if slot == "offHand":
        if "focus" in combined:
            return "Tasalian Focus"
        if "buckler" in combined:
            return "Ornate Buckler"
        if "shield" in combined:
            return "Blacksteel Tower Shield"
        if "poison" in combined or "toxic" in combined or "chaos" in combined:
            return "Toxic Quiver"
        return "Broadhead Quiver"
    if slot == "helmet":
        if "evasion" in combined and "energy shield" in combined:
            return "Falcon Hood"
        if "energy shield" in combined or "es" in combined.split():
            return "Ancestral Tiara"
        if "armour" in combined:
            return "Masked Greathelm"
        return "Ancestral Tiara"
    if slot == "body":
        if "deflect" in combined or ("evasion" in combined and "energy shield" not in combined):
            return "Hardleather Coat"
        if "evasion" in combined and "energy shield" in combined:
            return "Falconer's Jacket"
        if "energy shield" in combined or "es" in combined.split():
            return "Twilight Regalia"
        if "armour" in combined:
            return "Ornate Plate"
        return "Falconer's Jacket"
    if slot == "gloves":
        if "armour" in combined:
            return "Titan Mitts"
        if "energy shield" in combined and "evasion" not in combined:
            return "Sirenscale Gloves"
        return "Gauze Wraps"
    if slot == "boots":
        if "deflect" in combined or ("evasion" in combined and "energy shield" not in combined):
            return "Hunting Shoes"
        if "evasion" in combined and "energy shield" in combined:
            return "Daggerfoot Shoes"
        if "armour" in combined:
            return "Stone Greaves"
        return "Sandsworn Sandals"
    if slot == "amulet":
        if "spirit" in combined:
            return "Solar Amulet"
        if "energy shield" in combined or "es" in combined.split():
            return "Lunar Amulet"
        return "Gold Amulet"
    if slot == "belt":
        return "Heavy Belt"
    if slot in ("leftRing", "rightRing"):
        if "resistance" in combined or "resist" in combined:
            return "Prismatic Ring"
        return "Gold Ring"
    if slot == "flask1":
        return "Ultimate Life Flask"
    if slot == "flask2":
        return "Ultimate Mana Flask"
    return "Gold Ring"


def _fill_hash(line: str, slot: str) -> str:
    low = line.lower()
    if "adds # to # physical" in low:
        return re.sub(r"Adds\s+#\s+to\s+#", "Adds 18 to 32" if slot in ("mainHand", "offHand") else "Adds 9 to 15", line, flags=re.I)
    if "adds # to # lightning" in low:
        return re.sub(r"Adds\s+#\s+to\s+#", "Adds 5 to 95" if slot == "mainHand" else "Adds 3 to 45", line, flags=re.I)
    if "adds # to # fire" in low or "adds # to # cold" in low:
        return re.sub(r"Adds\s+#\s+to\s+#", "Adds 28 to 52" if slot == "mainHand" else "Adds 12 to 24", line, flags=re.I)
    if "increased physical damage" in low:
        return line.replace("#", "130" if slot == "mainHand" else "30")
    if "resistance" in low:
        return line.replace("#", "32")
    if "movement speed" in low:
        return line.replace("#", "30")
    if "deflection" in low:
        return line.replace("#", "20")
    if "energy shield" in low or "evasion" in low or "armour" in low:
        return line.replace("#", "85" if "%" in line else "75")
    if "life" in low or "mana" in low:
        return line.replace("#", "95")
    if "spirit" in low:
        return line.replace("#", "35")
    if "attack speed" in low or "cast speed" in low:
        return line.replace("#", "14")
    if "level of all" in low:
        return line.replace("#", "2")
    return line.replace("#", "20")


def _priority_to_mods(wants: list[str], slot: str, notes: list[str]) -> list[str]:
    """Map abstract stat priority phrases from a .build file to realistic mid-endgame PoB2 mods."""
    mods: list[str] = []
    seen: set[str] = set()

    def add(line: str) -> None:
        key = line.lower()
        if key not in seen:
            seen.add(key)
            mods.append(line)

    is_weapon = slot == "mainHand"
    is_quiver = slot == "offHand"
    is_jewellery = slot in ("amulet", "belt", "leftRing", "rightRing")
    is_armour = slot in ("helmet", "body", "gloves", "boots")

    for raw in wants:
        low = raw.lower().strip()
        if not low:
            continue
        if _MOD_LINE.match(raw):
            add(_fill_hash(raw.strip(), slot))
            continue

        if "movement speed" in low or re.search(r"\bms\b", low):
            add("30% increased Movement Speed")
        if "deflect" in low:
            add("Gain Deflection Rating equal to 22% of Evasion Rating")
        if "elemental res" in low or "all res" in low:
            add("+14% to all Elemental Resistances")
        else:
            if "fire" in low and ("res" in low):
                add("+34% to Fire Resistance")
            if "cold" in low and ("res" in low):
                add("+34% to Cold Resistance")
            if "lightning" in low and ("res" in low):
                add("+34% to Lightning Resistance")
            if "chaos" in low and ("res" in low):
                add("+25% to Chaos Resistance")
            elif "res" in low and not any(e in low for e in ("fire", "cold", "lightning")):
                add("+32% to Fire Resistance")
                add("+32% to Cold Resistance")
        if ("maximum life" in low or "health" in low or re.search(r"\b(life|hp)\b", low)) and "regen" not in low and "leech" not in low:
            add("+110 to maximum Life" if slot in ("body", "helmet") else "+85 to maximum Life")
        if "energy shield" in low or re.search(r"\bes\b", low):
            if "%" in low or "increased" in low:
                add("95% increased Energy Shield")
            else:
                add("+65 to maximum Energy Shield" if not is_jewellery else "+35 to maximum Energy Shield")
                if is_armour:
                    add("85% increased Energy Shield")
        if "evasion" in low or re.search(r"\beva\b", low):
            if "%" in low or "increased" in low:
                add("95% increased Evasion Rating")
            else:
                add("+180 to Evasion Rating" if is_armour else "+120 to Evasion Rating")
                if is_armour:
                    add("90% increased Evasion Rating")
        if "armour" in low or "armor" in low:
            add("+220 to Armour")
            if is_armour:
                add("90% increased Armour")
        if "spirit" in low:
            add("+35 to Spirit")
        if "poison" in low and ("magnitude" in low or "ailment" in low or "damage" in low):
            add("32% increased Magnitude of Poison you inflict")
        if "projectile" in low and ("skill" in low or "level" in low):
            add("+3 to Level of all Projectile Skills" if slot == "amulet" else "+1 to Level of all Projectile Skills")
        elif "attack" in low and ("skill" in low or "level" in low):
            add("+2 to Level of all Attack Skills")
        elif "spell" in low and ("skill" in low or "level" in low):
            add("+2 to Level of all Spell Skills")
        if "attack speed" in low:
            add("15% increased Attack Speed" if is_weapon else "10% increased Attack Speed")
        if "cast speed" in low:
            add("20% increased Cast Speed")
        if "physical damage" in low:
            if is_weapon:
                add("140% increased Physical Damage")
                add("Adds 20 to 34 Physical Damage")
            else:
                add("Adds 9 to 15 Physical Damage to Attacks")
        if "lightning damage" in low:
            add("Adds 6 to 110 Lightning Damage" if is_weapon else "Adds 2 to 38 Lightning Damage to Attacks")
        if "cold damage" in low:
            add("Adds 28 to 52 Cold Damage" if is_weapon else "Adds 10 to 20 Cold Damage to Attacks")
        if "fire damage" in low:
            add("Adds 28 to 52 Fire Damage" if is_weapon else "Adds 10 to 20 Fire Damage to Attacks")
        if "damage with bow" in low or (is_quiver and "bow" in low):
            add("32% increased Damage with Bow Skills")
        if "critical" in low or re.search(r"\bcrit\b", low):
            if "damage" in low or "multi" in low or "bonus" in low:
                add("30% increased Critical Damage Bonus")
            else:
                add("28% increased Critical Hit Chance")
        if "mana regen" in low:
            add("45% increased Mana Regeneration Rate")
        elif "mana" in low:
            add("+80 to maximum Mana")
        if "all attribute" in low or re.search(r"\bstats\b", low):
            add("+14 to all Attributes")
        else:
            if "strength" in low or re.search(r"\bstr\b", low):
                add("+25 to Strength")
            if "dexterity" in low or re.search(r"\bdex\b", low):
                add("+25 to Dexterity")
            if "intelligence" in low or re.search(r"\bint\b", low):
                add("+25 to Intelligence")
        if "rarity" in low:
            add("18% increased Rarity of Items found")

    # Note any named runes/idols mentioned in slot notes (cannot safely auto-socket unknown ones)
    rune_mentions = re.findall(
        r"((?:[A-Z][a-z]+(?:'s)?\s+){0,3}(?:Rune|Idol)\s+of\s+[A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)",
        " ".join(notes),
    )
    if rune_mentions:
        seen_r = set()
        for rn in rune_mentions:
            clean = rn.strip()
            if clean.lower() not in seen_r:
                seen_r.add(clean.lower())
                if "warding" in clean.lower() and slot == "body":
                    add("50% reduced effect of Curses on you")
    return mods[:8]


def _is_concrete_mod_line(line: str) -> bool:
    """True when a line from a .build file looks like an actual item modifier rather than an abstract stat priority."""
    text = (line or "").strip()
    if not text or _ABSTRACT_PRIORITY_RE.search(text):
        return False
    if _MOD_LINE.match(text):
        return True
    if _CONCRETE_MOD_START_RE.match(text) and (re.search(r"\d|#", text) or text.lower().startswith("allocates ")):
        return True
    return False


def _synthesize_slot_item(slot: str, entry: dict[str, Any]) -> tuple[str, str]:
    """Return (pob_item_text, source_tag) where source_tag is 'unique_exact' | 'guide_mods' | 'estimated_priorities'."""
    unique_name = str(entry.get("unique") or "").strip()
    if unique_name:
        uniques = _load_pob_uniques()
        exact = uniques.get(_norm_key(unique_name))
        if exact:
            return exact, "unique_exact"

    wants = [str(w).strip() for w in (entry.get("wants") or []) if str(w).strip()]
    exact_mods = [str(m).strip() for m in (entry.get("exact_mods") or []) if str(m).strip()]
    notes = list(entry.get("notes") or [])
    base_hint = str(entry.get("base") or "").strip()
    base = _match_base_type(slot, base_hint, " ".join(wants + notes))

    concrete_from_wants = [w for w in wants if _is_concrete_mod_line(w)]
    if exact_mods:
        source_tag = "guide_mods"
        mods = [_fill_hash(m, slot) for m in exact_mods][:8]
    elif concrete_from_wants and len(concrete_from_wants) * 2 >= len(wants):
        # Mobalytics .build exports often store exact 6-mod items inside `additional_text` (parsed into `wants`).
        source_tag = "guide_mods"
        mods = [_fill_hash(m, slot) for m in concrete_from_wants][:8]
    else:
        source_tag = "estimated_priorities"
        mods = _priority_to_mods(wants, slot, notes)
        if not mods and not slot.startswith("flask"):
            mods = ["+60 to maximum Life", "+20% to Fire Resistance", "+20% to Cold Resistance"]

    header = [f"Rarity: {'MAGIC' if slot.startswith('flask') else 'RARE'}"]
    if not slot.startswith("flask"):
        header.append(f"Guide {slot.title()}")
    header.append(base)
    if slot not in ("amulet", "belt", "leftRing", "rightRing", "offHand"):
        header.append("Quality: 20")
    header.append("Implicits: 0")
    return "\n".join(header + mods), source_tag


def encode_pob_code(xml_text: str) -> str:
    """Encode a PathOfBuilding2 XML string into a standard PoB2 share code."""
    compressed = zlib.compress(xml_text.encode("utf-8"))
    return base64.urlsafe_b64encode(compressed).decode("ascii")


def build_guide_pob_xml(
    guide: dict[str, Any],
    stage_idx: int | None = None,
    level: int | None = None,
) -> tuple[str, dict[str, Any]]:
    """Build a complete <PathOfBuilding2> XML from one stage of a parsed guide."""
    stages = guide.get("stages") or []
    if not stages:
        raise ValueError("Guide has no stages to build.")
    idx = min(max(0, stage_idx if stage_idx is not None else int(guide.get("stage") or 0)), len(stages) - 1)
    stage = stages[idx]
    char_level = max(1, min(100, int(level or 90)))
    gem_level = 20 if char_level >= 80 else max(1, min(20, char_level // 4))

    tree = get_passive_tree()
    class_name, ascendancy, class_int_id, asc_internal_id = tree.resolve_build_ascendancy(
        str(stage.get("ascendancy") or guide.get("ascendancy") or ""),
        str(stage.get("class_name") or guide.get("class_name") or ""),
    )
    if not class_int_id:
        class_name = class_name or "Ranger"
        class_int_id = stage.get("class_integer_id") or 2
    asc_internal_id = str(stage.get("ascendancy_internal_id") or asc_internal_id or "")

    # Active passive nodes for the chosen level.
    # Mobalytics .build exports frequently list shared bridge nodes under BOTH weapon_set 0 and 1.
    # Never place a weapon_set == 0 node into <WeaponSet1>/<WeaponSet2>, or PoB2 prunes downstream shared nodes.
    missing_passives_key = "passives" not in stage
    raw_passives = stage.get("passives") or []

    def _collect_passives(apply_level_filter: bool) -> tuple[list[str], dict[int, list[str]], dict[str, str]]:
        shared_set: set[str] = set()
        ws_sets: dict[int, set[str]] = {1: set(), 2: set()}
        ordered_all: list[str] = []
        seen_all: set[str] = set()
        raw_id_by_nid: dict[str, str] = {}
        for p in raw_passives:
            if isinstance(p, dict):
                lv = p.get("levels") or [0, 100]
                if apply_level_filter and not (lv[0] <= char_level <= lv[1]):
                    continue
                nid = str(p.get("id") or "").strip()
                ws = int(p.get("weapon_set") or 0)
                rid = str(p.get("raw_id") or "")
            else:
                nid = str(p).strip()
                ws = 0
                rid = ""
            if not nid or not nid.isdigit():
                continue
            if rid and nid not in raw_id_by_nid:
                raw_id_by_nid[nid] = rid
            if nid not in seen_all:
                seen_all.add(nid)
                ordered_all.append(nid)
            if ws == 0:
                shared_set.add(nid)
            elif ws in (1, 2):
                ws_sets[ws].add(nid)
        ws_only = {
            ws_num: sorted(ws_sets[ws_num] - shared_set, key=lambda x: int(x))
            for ws_num in (1, 2)
        }
        return ordered_all, ws_only, raw_id_by_nid

    shared_nodes, ws_nodes, raw_id_by_nid = _collect_passives(apply_level_filter=True)
    if not shared_nodes and raw_passives:
        shared_nodes, ws_nodes, raw_id_by_nid = _collect_passives(apply_level_filter=False)

    # Include standard PoE 2 campaign quest reward nodes (+100 Spirit, Life, Mana, Resists) at endgame level
    # because .build files omit quest rewards.
    quest_nodes_added = 0
    if char_level >= 65:
        seen_all = set(shared_nodes)
        for qid in _ENDGAME_QUEST_NODES:
            if qid in tree.nodes and qid not in seen_all:
                shared_nodes.append(qid)
                seen_all.add(qid)
                quest_nodes_added += 1

    # Classify PoE 2 travel Attribute nodes (+5 to any Attribute) into Str/Dex/Int overrides.
    dex_nodes: list[str] = []
    int_nodes: list[str] = []
    str_nodes: list[str] = []
    for nid in shared_nodes:
        node = tree.nodes.get(nid)
        if not node or node.get("name") != "Attribute":
            continue
        rid = (raw_id_by_nid.get(nid) or node.get("stringId") or "").lower()
        if rid.startswith("strength"):
            str_nodes.append(nid)
        elif rid.startswith("intelligence"):
            int_nodes.append(nid)
        else:
            dex_nodes.append(nid)

    root = ET.Element("PathOfBuilding2")
    ET.SubElement(
        root,
        "Build",
        {
            "level": str(char_level),
            "targetVersion": "0_1",
            "className": class_name,
            "ascendClassName": ascendancy,
            "mainSocketGroup": "1",
        },
    )

    tree_el = ET.SubElement(root, "Tree", {"activeSpec": "1"})
    spec_el = ET.SubElement(
        tree_el,
        "Spec",
        {
            "title": str(stage.get("name") or "Guide"),
            "treeVersion": tree.version if re.match(r"^\d+_\d+$", str(tree.version)) else "1_0",
            "classInternalId": str(class_int_id),
            "ascendancyInternalId": asc_internal_id,
            "nodes": ",".join(shared_nodes),
        },
    )
    for ws_num in (1, 2):
        if ws_nodes[ws_num]:
            ET.SubElement(spec_el, f"WeaponSet{ws_num}", {"nodes": ",".join(ws_nodes[ws_num])})
    if dex_nodes or int_nodes or str_nodes:
        overrides_el = ET.SubElement(spec_el, "Overrides")
        attr_attrs: dict[str, str] = {
            "dexNodes": ",".join(sorted(set(dex_nodes), key=lambda x: int(x))),
            "intNodes": ",".join(sorted(set(int_nodes), key=lambda x: int(x))),
            "strNodes": ",".join(sorted(set(str_nodes), key=lambda x: int(x))),
        }
        ET.SubElement(overrides_el, "AttributeOverride", attr_attrs)

    # Skills
    by_name, by_id = _load_pob_gems()
    skills_el = ET.SubElement(root, "Skills", {"activeSkillSet": "1"})
    skill_set_el = ET.SubElement(skills_el, "SkillSet", {"id": "1"})
    for sk in stage.get("skills") or []:
        if not isinstance(sk, dict) or not sk.get("name"):
            continue
        lv = sk.get("levels") or [0, 100]
        if lv[1] < char_level:
            continue
        supports = [str(s) for s in (sk.get("supports") or []) if s]
        support_blob = " ".join(supports).lower()
        use_poison_statset = any(kw in support_blob for kw in _POISON_SUPPORT_KEYWORDS)
        group_el = ET.SubElement(
            skill_set_el,
            "Skill",
            {
                "enabled": "true",
                "mainActiveSkill": "1",
                "set1": "true",
                "set2": "true",
                "set3": "true",
            },
        )
        for gname, is_main in [(str(sk["name"]), True), *[(s, False) for s in supports]]:
            info = by_name.get(gname.lower()) or by_id.get(gname.lower())
            attrs = {
                "nameSpec": info["name"] if info else gname,
                "level": str(gem_level if is_main else 1 if info and info.get("isSupport") else gem_level),
                "quality": "20",
                "enabled": "true",
                "enableGlobal1": "true",
                "enableGlobal2": "true",
            }
            if info:
                attrs["gemId"] = info["gameId"]
                if info.get("grantedEffectId"):
                    attrs["skillId"] = info["grantedEffectId"]
                if info.get("variantId"):
                    attrs["variantId"] = info["variantId"]
            gem_el = ET.SubElement(group_el, "Gem", attrs)
            if is_main and use_poison_statset and info and info.get("grantedEffectId"):
                add_ss = str(info.get("additionalStatSet1") or "").lower()
                if "cloud" in add_ss or "burst" in add_ss:
                    ge_id = str(info["grantedEffectId"])
                    ET.SubElement(gem_el, "StatSetIndex", {"grantedEffect": ge_id, "index": "2"})
                    ET.SubElement(gem_el, "StatSetCalcsIndex", {"grantedEffect": ge_id, "index": "2"})

    # Items
    items_el = ET.SubElement(root, "Items", {"activeItemSet": "1"})
    item_set_el = ET.SubElement(items_el, "ItemSet", {"id": "1"})
    exact_uniques: list[str] = []
    guide_mod_slots: list[str] = []
    estimated_slots: list[str] = []
    missing_uniques: list[str] = []

    next_item_id = 1
    stage_slots = stage.get("slots") or {}
    for slot_key in _SLOT_ORDER:
        entries = stage_slots.get(slot_key)
        if not entries:
            continue
        entry = _entry_for_level(entries, char_level)
        if entry.get("unique") and _norm_key(str(entry["unique"])) not in _load_pob_uniques():
            missing_uniques.append(str(entry["unique"]))
        item_text, source_tag = _synthesize_slot_item(slot_key, entry)
        item_el = ET.SubElement(items_el, "Item", {"id": str(next_item_id)})
        item_el.text = f"\n{item_text}\n"
        ET.SubElement(item_set_el, "Slot", {"name": _POB_SLOT_NAMES[slot_key], "itemId": str(next_item_id)})
        if source_tag == "unique_exact":
            exact_uniques.append(_POB_SLOT_NAMES[slot_key])
        elif source_tag == "guide_mods":
            guide_mod_slots.append(_POB_SLOT_NAMES[slot_key])
        else:
            estimated_slots.append(_POB_SLOT_NAMES[slot_key])
        next_item_id += 1

    # Config (resistance penalty scales with character level)
    res_penalty = 0 if char_level <= 15 else (-30 if char_level <= 45 else -60)
    config_el = ET.SubElement(root, "Config", {"activeConfigSet": "1"})
    config_set_el = ET.SubElement(config_el, "ConfigSet", {"id": "1", "title": "Guide"})
    ET.SubElement(config_set_el, "Input", {"name": "resistancePenalty", "number": str(res_penalty)})

    xml_text = '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(root, encoding="unicode")

    caveats: list[str] = []
    if missing_passives_key:
        caveats.append(
            "This guide was saved before v1.15.3 — remove it and re-upload your .zip/.build file to load its passive tree, ascendancy, author, and source link."
        )
    if estimated_slots:
        caveats.append(
            f"Rare priority slots synthesized with mid-endgame estimated rolls: {', '.join(estimated_slots)}."
        )
    if missing_uniques:
        caveats.append(f"Uniques not found in local PoB2 data (substituted as rare): {', '.join(missing_uniques)}.")
    unresolved = int(stage.get("passives_unresolved") or 0)
    if unresolved:
        caveats.append(f"{unresolved} passive node ID(s) from the .build file could not be matched to the current tree.")
    if not shared_nodes and not missing_passives_key:
        caveats.append("No passive tree nodes were present in this guide stage.")
    if quest_nodes_added:
        caveats.append(
            f"Included {quest_nodes_added} standard endgame campaign quest reward passives (+100 Spirit, Life, Mana, Resistances) since .build files omit quest rewards."
        )
    caveats.append("Jewels, runes, and custom PoB2 config toggles (charges, curses, shock, etc.) are not encoded in .build files.")

    meta: dict[str, Any] = {
        "stage_index": idx,
        "stage_name": str(stage.get("name") or f"Stage {idx + 1}"),
        "level": char_level,
        "class_name": class_name,
        "ascendancy": ascendancy,
        "author": str(stage.get("author") or guide.get("author") or ""),
        "link": str(stage.get("link") or guide.get("link") or ""),
        "passives_resolved": len(shared_nodes) - quest_nodes_added,
        "passives_unresolved": unresolved,
        "exact_uniques": exact_uniques,
        "guide_mod_slots": guide_mod_slots,
        "estimated_slots": estimated_slots,
        "caveats": caveats,
    }
    return xml_text, meta


def _rebalance_attribute_overrides(xml_text: str, raw_stats: dict[str, Any]) -> str | None:
    """Reallocate surplus PoE 2 travel Attribute nodes (+5 each) to cover Str/Dex/Int deficits without dropping donors below Req*."""
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError:
        return None
    ao = root.find("./Tree/Spec/Overrides/AttributeOverride")
    if ao is None:
        return None

    def _num(key: str) -> float:
        try:
            return float(raw_stats.get(key) or 0)
        except (TypeError, ValueError):
            return 0.0

    attr_keys = {
        "str": ("Str", "ReqStr", "strNodes"),
        "dex": ("Dex", "ReqDex", "dexNodes"),
        "int": ("Int", "ReqInt", "intNodes"),
    }
    cur = {k: _num(ck) for k, (ck, _, _) in attr_keys.items()}
    req = {k: _num(rk) for k, (_, rk, _) in attr_keys.items()}
    nodes: dict[str, list[str]] = {
        k: [n.strip() for n in (ao.attrib.get(xml_attr) or "").split(",") if n.strip().isdigit()]
        for k, (_, _, xml_attr) in attr_keys.items()
    }

    moved = 0
    while True:
        deficits = sorted(
            ((req[k] - cur[k], k) for k in attr_keys if cur[k] < req[k]),
            reverse=True,
        )
        if not deficits:
            break
        _, target = deficits[0]
        donors = sorted(
            ((cur[k] - req[k], k) for k in attr_keys if k != target and (cur[k] - req[k]) >= 5.0 and nodes[k]),
            reverse=True,
        )
        if not donors:
            break
        _, donor = donors[0]
        moved_id = nodes[donor].pop()
        nodes[target].append(moved_id)
        cur[donor] -= 5.0
        cur[target] += 5.0
        moved += 1

    if moved == 0:
        return None

    for k, (_, _, xml_attr) in attr_keys.items():
        ao.attrib[xml_attr] = ",".join(sorted(set(nodes[k]), key=int))
    return '<?xml version="1.0" encoding="UTF-8"?>\n' + ET.tostring(root, encoding="unicode")


def simulate_guide_stage(
    guide: dict[str, Any],
    engine: Any,
    stage_idx: int | None = None,
    level: int | None = None,
    current_build: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Synthesize PoB2 XML for a guide stage, calculate exact stats in headless PoB2, and return a share code."""
    effective_level = level or (build_level(current_build) if current_build else 90)
    if effective_level < 1:
        effective_level = 90

    xml_text, meta = build_guide_pob_xml(guide, stage_idx=stage_idx, level=effective_level)
    guide_for_view = {**guide, "stage": meta["stage_index"]}
    view = guide_view(guide_for_view, current_build)

    pob_simulated = False
    pob_error = ""
    final_xml = xml_text
    main_skill = ""
    stats: dict[str, Any] = {}

    if engine is not None and engine.available():
        calc_xml = engine.save_calculated_xml(xml_text)
        if calc_xml:
            final_xml = calc_xml
            picked = engine.pick_damage_skill(calc_xml)
            if isinstance(picked, dict) and picked.get("changed") and picked.get("xml"):
                final_xml = picked["xml"]
                main_skill = str(picked.get("skill") or "")
            parsed = parse_pob_xml(final_xml)
            stats = parsed.get("pob_stats") or {}

            # 2-pass attribute travel node rebalance if Str/Dex/Int fall short while another attribute has surplus nodes.
            rebalanced = _rebalance_attribute_overrides(final_xml, stats.get("raw") or {})
            if rebalanced:
                re_calc = engine.save_calculated_xml(rebalanced)
                if re_calc:
                    final_xml = re_calc
                    parsed = parse_pob_xml(final_xml)
                    stats = parsed.get("pob_stats") or stats
                    raw_after = stats.get("raw") or {}
                    short = [
                        f"{lbl} {int(raw_after.get(ck) or 0)}/{int(raw_after.get(rk) or 0)}"
                        for lbl, ck, rk in (("Str", "Str", "ReqStr"), ("Dex", "Dex", "ReqDex"), ("Int", "Int", "ReqInt"))
                        if float(raw_after.get(ck) or 0) < float(raw_after.get(rk) or 0)
                    ]
                    if short:
                        meta["caveats"].append(
                            f"Attributes still slightly short after rebalancing travel nodes ({', '.join(short)}) — "
                            "missing Str/Int/Dex rolls likely come from jewels, runes, or exact tree node choices."
                        )

            if not main_skill:
                variants = parsed.get("variants") or []
                v0_skills = variants[0].get("skills") if variants else []
                if v0_skills:
                    main_skill = str(v0_skills[0].get("name") or "")
            pob_simulated = bool(stats)
        else:
            pob_error = str(getattr(engine, "last_error", "") or "PoB2 could not calculate this synthesized guide.")
    else:
        pob_error = "Path of Building 2 is not installed or unavailable; share code was generated without calculated stats."

    if pob_error:
        meta["caveats"].append(pob_error)

    return {
        "ok": True,
        "pob_simulated": pob_simulated,
        "pob_error": pob_error or None,
        "pob_code": encode_pob_code(final_xml),
        "main_skill": main_skill,
        "stats": stats,
        "current_stats": (current_build or {}).get("pob_stats") if isinstance(current_build, dict) else None,
        "passive_diff": view.get("passives_summary"),
        "meta": meta,
    }
