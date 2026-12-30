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
_GEM_FIELD_RE = re.compile(r'^\s*(name|gameId|grantedEffectId|gemType|tagString)\s*=\s*"([^"]*)"', re.M)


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
    base = lines[1]
    if base.startswith(("Version:", "League:", "Variant:", "Implicits:")):
        return None

    # Identify highest declared version index (1-based) so legacy mods are excluded
    versions_found: list[str] = []
    for ln in lines[2:]:
        if ln.startswith("Version:"):
            versions_found.append(ln)
    latest_ver = len(versions_found) if versions_found else 0

    body_lines: list[str] = []
    implicits_count = 0
    saw_implicits = False
    for ln in lines[2:]:
        if ln.startswith(("Version:", "League:", "Source:", "Variant:", "Selected Variant:", "Has Alt Variant:", "Alt Variant", "Limited to:", "Requires ")):
            continue
        if ln.startswith("Implicits:"):
            m = re.search(r"\d+", ln)
            implicits_count = int(m.group(0)) if m else 0
            saw_implicits = True
            continue
        vm = _VERSION_TAG_RE.search(ln)
        if vm and latest_ver > 0:
            allowed = {int(x) for x in re.findall(r"\d+", vm.group(1))}
            if allowed and latest_ver not in allowed:
                continue
        if "{variant:" in ln:
            vm2 = re.search(r"\{variant:([^}]+)\}", ln)
            if vm2 and "1" not in re.findall(r"\d+", vm2.group(1)):
                continue
        cleaned = _BRACE_TAG_RE.sub("", ln).strip()
        if not cleaned or cleaned.startswith("Grants Skill:"):
            continue
        cleaned = _RANGE_RE.sub(_mid_roll, cleaned)
        body_lines.append(cleaned)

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


def _synthesize_slot_item(slot: str, entry: dict[str, Any]) -> tuple[str, str]:
    """Return (pob_item_text, source_tag) where source_tag is 'unique_exact' | 'guide_mods' | 'estimated_priorities'."""
    unique_name = str(entry.get("unique") or "").strip()
    if unique_name:
        uniques = _load_pob_uniques()
        exact = uniques.get(_norm_key(unique_name))
        if exact:
            return exact, "unique_exact"

    wants = list(entry.get("wants") or [])
    exact_mods = list(entry.get("exact_mods") or [])
    notes = list(entry.get("notes") or [])
    base_hint = str(entry.get("base") or "").strip()
    base = _match_base_type(slot, base_hint, " ".join(wants + notes))

    concrete = [_fill_hash(m.strip(), slot) for m in exact_mods if m.strip()][:8]
    if concrete:
        source_tag = "guide_mods"
        mods = concrete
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

    # Active passive nodes for the chosen level
    shared_nodes: list[str] = []
    ws_nodes: dict[int, list[str]] = {1: [], 2: []}
    seen_nodes: set[str] = set()
    raw_passives = stage.get("passives") or []
    for p in raw_passives:
        if isinstance(p, dict):
            lv = p.get("levels") or [0, 100]
            if not (lv[0] <= char_level <= lv[1]):
                continue
            nid = str(p.get("id") or "").strip()
            ws = int(p.get("weapon_set") or 0)
        else:
            nid = str(p).strip()
            ws = 0
        if not nid or not nid.isdigit():
            continue
        if nid not in seen_nodes:
            seen_nodes.add(nid)
            shared_nodes.append(nid)
        if ws in (1, 2) and nid not in ws_nodes[ws]:
            ws_nodes[ws].append(nid)

    # Fallback: if level filter yielded no nodes, include all resolved stage passives
    if not shared_nodes and raw_passives:
        for p in raw_passives:
            nid = str(p.get("id") if isinstance(p, dict) else p).strip()
            if nid and nid.isdigit() and nid not in seen_nodes:
                seen_nodes.add(nid)
                shared_nodes.append(nid)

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
        group_el = ET.SubElement(skill_set_el, "Skill", {"enabled": "true", "mainActiveSkill": "1"})
        for gname, is_main in [(str(sk["name"]), True), *[(str(s), False) for s in (sk.get("supports") or []) if s]]:
            info = by_name.get(gname.lower()) or by_id.get(gname.lower())
            attrs = {
                "nameSpec": info["name"] if info else gname,
                "level": str(gem_level if is_main else 1 if info and info.get("isSupport") else gem_level),
                "quality": "20",
                "enabled": "true",
            }
            if info:
                attrs["gemId"] = info["gameId"]
                if info.get("grantedEffectId"):
                    attrs["skillId"] = info["grantedEffectId"]
            ET.SubElement(group_el, "Gem", attrs)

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
    if estimated_slots:
        caveats.append(
            f"Rare priority slots synthesized with mid-endgame estimated rolls: {', '.join(estimated_slots)}."
        )
    if missing_uniques:
        caveats.append(f"Uniques not found in local PoB2 data (substituted as rare): {', '.join(missing_uniques)}.")
    unresolved = int(stage.get("passives_unresolved") or 0)
    if unresolved:
        caveats.append(f"{unresolved} passive node ID(s) from the .build file could not be matched to the current tree.")
    if not shared_nodes:
        caveats.append("No passive tree nodes were present in this guide stage.")
    caveats.append("Jewels, flasks, runes, and custom PoB2 config toggles (charges, curses, shock, etc.) are not encoded in .build files.")

    meta: dict[str, Any] = {
        "stage_index": idx,
        "stage_name": str(stage.get("name") or f"Stage {idx + 1}"),
        "level": char_level,
        "class_name": class_name,
        "ascendancy": ascendancy,
        "author": str(stage.get("author") or guide.get("author") or ""),
        "link": str(stage.get("link") or guide.get("link") or ""),
        "passives_resolved": len(shared_nodes),
        "passives_unresolved": unresolved,
        "exact_uniques": exact_uniques,
        "guide_mod_slots": guide_mod_slots,
        "estimated_slots": estimated_slots,
        "caveats": caveats,
    }
    return xml_text, meta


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
