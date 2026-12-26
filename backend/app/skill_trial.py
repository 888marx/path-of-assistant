"""What a skill the build does not have would do in it: PoB2 calculates it in a copy of the build.

Without this the chat had no number for such a skill and told the player it cannot be calculated. The gem goes
into the build's XML, in place of the skill it would replace or as one more, and the usual engine calls
(``skill_details``, ``try_supports``) run on that copy. The stored build is never written.
"""

from __future__ import annotations

import xml.etree.ElementTree as ET
from typing import Any

from app.pob_gems import can_support, load_gems
from app.support_advice import MIN_GAIN, SHORTLIST, _dps, _effects, _families, _is_conditional, _percent, _Skill, usable_supports

DEFAULT_SOCKETS = 2  # a build without any supported skill to go by
MAX_PARTS = 6
_NOTE = (
    "Calculated by PoB2 in a copy of the build, with the build's gear, passives and Config; nothing was changed. `parts` are the "
    "separate hits of the skill, never add them up: PoB2 does not know which of them land. `dps` is PoB2's number, and "
    "`damage_per_use_x_speed` the same without extras PoB2 multiplies in for one skill only (Barrage's repeats, "
    "several hits), so compare skills by both. That is ONE hit per use: `projectiles` is how many the skill fires, and every further one that hits "
    "the same enemy adds as much again. How many do is not known. "
    "What the skill needs in play (another skill's arrows, a combo, a corpse) is in `description` and not in the numbers. "
    "`with_best_supports` holds the measured best supports, best first, whether or not the player owns them, and the skill's numbers with them in."
)


def find_skill(gems: list[dict[str, Any]], name: str) -> tuple[dict[str, Any] | None, list[str]]:
    """The skill gem of that name, or (None, names close to it)."""
    wanted = name.strip().lower()
    skills = [g for g in gems if not any(g.get(k) for k in ("support", "from_item", "from_tree", "hidden", "legacy"))]
    exact = next((g for g in skills if g["name"].lower() == wanted), None)
    if exact or not wanted:
        return exact, []
    near = [g for g in skills if wanted in g["name"].lower()]
    if len(near) == 1:
        return near[0], []
    return None, [g["name"] for g in near][:8]


def _gem_element(gem: dict[str, Any], level: int, quality: int = 0) -> ET.Element:
    return ET.Element(
        "Gem",
        {
            "enabled": "true", "enableGlobal1": "true", "enableGlobal2": "true", "count": "1", "gemId": gem["id"],
            "nameSpec": gem["name"], "level": str(level), "quality": str(quality),
        },
    )


def build_with_skill(
    build_xml: str,
    gem: dict[str, Any],
    level: int,
    supports: list[dict[str, Any]] | None = None,
    part: int = 1,
    replace_index: int | None = None,
    like_index: int | None = None,
) -> str:
    """``build_xml`` with ``gem`` as a skill: in the group ``replace_index``, else as a new last group.

    A new group is on in the same weapon sets as the group ``like_index``. ``part`` picks the skill's stat set.
    """
    root = ET.fromstring(build_xml)
    skills = root.find("Skills")
    if skills is None:
        raise ValueError("the build has no skills")
    sets = skills.findall("SkillSet")
    active = skills.attrib.get("activeSkillSet")
    parent = next((s for s in sets if s.attrib.get("id") == active), sets[0] if sets else skills)
    groups = parent.findall("Skill")
    if replace_index is not None:
        if not 1 <= replace_index <= len(groups):
            raise ValueError("the skill to replace is not a gem of the build")
        group = groups[replace_index - 1]
        for child in list(group):
            group.remove(child)
    else:
        like = groups[like_index - 1].attrib if like_index and like_index <= len(groups) else {}
        group = ET.SubElement(parent, "Skill", {k: like.get(k, "true") for k in ("set1", "set2", "set3")})
    group.attrib.update({"enabled": "true", "mainActiveSkill": "1", "mainActiveSkillCalcs": "1"})
    main = _gem_element(gem, level)
    if part > 1 and gem.get("skill_id"):
        ET.SubElement(main, "StatSetIndex", {"grantedEffect": gem["skill_id"], "index": str(part)})
    group.append(main)
    for support in supports or []:
        group.append(_gem_element(support, support.get("max_level") or 1))
    return ET.tostring(root, encoding="unicode")


def _skill_name(entry: dict[str, Any]) -> str:
    return next((g["name"] for g in entry.get("gems") or [] if not g.get("support")), "")


def _entry(details: list[dict[str, Any]] | None, name: str, index: int | None = None) -> dict[str, Any] | None:
    """The skill at ``index``, or the last one of that name (a new group goes last)."""
    found = [e for e in details or [] if _skill_name(e) == name and not e.get("source") and (index is None or e["index"] == index)]
    return found[-1] if found else None


def _numbers(stats: dict[str, Any] | None) -> dict[str, Any]:
    stats = stats or {}
    out: dict[str, Any] = {"dps": round(_dps(stats))}
    if stats.get("AverageDamage") and stats.get("Speed"):
        out["damage_per_use_x_speed"] = round(stats["AverageDamage"] * stats["Speed"])
    for key, label in (
        ("AverageDamage", "damage_per_hit"), ("Speed", "uses_per_second"), ("ProjectileCount", "projectiles"),
        ("ManaCost", "mana_cost"), ("Cooldown", "cooldown_s"), ("AreaOfEffectRadiusMetres", "area_radius_m"),
    ):
        if stats.get(key):
            out[label] = round(stats[key], 2)
    return out


def _missing_attributes(stats: dict[str, Any]) -> dict[str, dict[str, float]]:
    out = {}
    for key, label in (("Str", "strength"), ("Dex", "dexterity"), ("Int", "intelligence")):
        if stats.get(f"Req{key}", 0) > stats.get(key, 0):
            out[label] = {"needed": stats[f"Req{key}"], "has": stats.get(key, 0)}
    return out


def _best_supports(skill: _Skill, candidates: list[dict[str, Any]], sockets: int) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """(the supports that add the most damage, best first; those that would only under a condition)."""
    looks = [
        (gem, stats)
        for gem, stats in zip(candidates, skill.measure([{skill.free_place: gem} for gem in candidates]))
        if stats and _dps(stats) > _dps(skill.base) * (1 + MIN_GAIN)
    ]
    looks.sort(key=lambda look: -_dps(look[1]))
    looks = [look for i, look in enumerate(looks) if not any(_families(look[0]) & _families(better[0]) for better in looks[:i])]
    conditional = [{"name": g["name"], "dps_percent": _percent(_dps(s), _dps(skill.base)), "effects": _effects(g)} for g, s in looks if _is_conditional(g)]
    shortlist = [gem for gem, _ in looks if not _is_conditional(gem) and gem.get("tier")][:SHORTLIST]
    chosen: dict[int, dict[str, Any]] = {}
    now = skill.base
    for place in range(skill.free_place, skill.free_place + sockets):
        options = [gem for gem in shortlist if skill.fits(gem, place, chosen)]
        results = skill.measure([{**chosen, place: gem} for gem in options]) if options else []
        best = max(zip(options, results), key=lambda pair: _dps(pair[1]), default=None)
        if best is None or _dps(best[1]) <= _dps(now) * (1 + MIN_GAIN):
            break
        chosen[place], now = best
    return list(chosen.values()), conditional[:4]


def try_skill(
    build_xml: str, engine: Any, skill: str, instead_of: str | None = None, level: int | None = None, max_tier: int | None = None
) -> dict[str, Any]:
    """PoB2's numbers for ``skill`` in the build, added to it or ``instead_of`` one of its skills."""
    unavailable = {"ok": False, "error": "not_available", "message": "Path of Building 2 could not calculate this build."}
    gems = load_gems()
    details = engine.skill_details(build_xml) if gems else None
    if not gems or not details:
        return unavailable
    gem, near = find_skill(gems, skill)
    if gem is None:
        return {"ok": False, "error": "unknown_skill", "message": f"There is no skill gem '{skill}'.", "similar": near}

    own = [e for e in details if e.get("enabled") and not e.get("source") and _skill_name(e)]
    old = None
    if instead_of:
        wanted = instead_of.strip().lower()
        old = next((e for e in own if _skill_name(e).lower() == wanted), None) or next((e for e in own if wanted in _skill_name(e).lower()), None)
        if old is None:
            return {
                "ok": False, "error": "unknown_skill", "message": f"The build has no skill gem '{instead_of}' to replace.",
                "skills": [_skill_name(e) for e in own],
            }
    main = next((e for e in details if e.get("main")), None)
    model = old or (main if main in own else None) or next(iter(own), None)
    if level is None:
        level = next((g.get("level") for g in (model or {}).get("gems", []) if not g.get("support")), None) or gem.get("max_level") or 1
    level = max(1, min(int(level), gem.get("max_level") or 40))
    by_name = {g["name"]: g for g in gems if g.get("support")}
    old_supports = [by_name[g["name"]] for g in (model or {}).get("gems", []) if g.get("support") and g["name"] in by_name]
    sockets = len(old_supports) or DEFAULT_SOCKETS
    place = {"replace_index": old["index"] if old else None, "like_index": model["index"] if model else None}
    parts = (gem.get("parts") or [gem["name"]])[:MAX_PARTS]

    def calculated(part: int, supports: list[dict[str, Any]] | None = None) -> tuple[str, list[dict[str, Any]], dict[str, Any]] | None:
        xml = build_with_skill(build_xml, gem, level, supports, part, **place)
        after = engine.skill_details(xml)
        entry = _entry(after, gem["name"], old["index"] if old else None)
        return (xml, after, entry) if entry else None

    try:
        bare = [calculated(number) for number in range(1, len(parts) + 1)]
        if not bare[0]:
            return unavailable
        # The supports are chosen for the part that deals the most damage
        strongest = max(range(len(bare)), key=lambda i: _dps(bare[i][2].get("stats")) if bare[i] else -1)
        xml, after, entry = bare[strongest]
        chosen: list[dict[str, Any]] = []
        conditional: list[dict[str, Any]] = []
        out: dict[str, Any] = {
            "ok": True, "source": "Path of Building 2", "skill": gem["name"], "in_build": False, "level": level, "quality": 0,
            "description": gem.get("description"), "weapon": gem.get("weapon"), "support_sockets": sockets,
        }
        if _dps(entry.get("stats")):
            candidates = [g for g in usable_supports(gems, max_tier) if can_support(g, gem)]
            measured = _Skill(xml, engine, entry, gem, gems)
            chosen, conditional = _best_supports(measured, candidates, sockets)
            if missing := _missing_attributes(measured.base):
                out["missing_attributes"] = missing
            kept = [g for g in old_supports if can_support(g, gem)]
            if old and kept:
                same = calculated(strongest + 1, kept)
                if same:
                    out["with_the_replaced_skills_supports"] = {
                        "part": parts[strongest], "supports": [g["name"] for g in kept], **_numbers(same[2].get("stats")),
                    }
            final = [calculated(number, chosen) for number in range(1, len(parts) + 1)] if chosen else bare
            out["with_best_supports"] = {
                "supports": [{"name": g["name"], "tier": g.get("tier"), "effects": _effects(g)} for g in chosen],
                "parts": [{"part": label, **_numbers(result[2].get("stats"))} for label, result in zip(parts, final) if result],
            }
            if conditional:
                out["only_under_a_condition"] = conditional
            after = (final[strongest] or bare[strongest])[1]
        else:
            out["no_damage"] = (
                "PoB2 shows no damage of its own for this skill in this build: it deals none (a buff, mark or curse), or it cannot be used "
                "with the build's weapon."
            )
    except (RuntimeError, ValueError, ET.ParseError):
        return unavailable

    if old:
        out["instead_of"] = {
            "skill": _skill_name(old), "supports": [g["name"] for g in old["gems"] if g.get("support")], **_numbers(old.get("stats")),
        }
    if main and main is not old:
        then = next((e for e in after if e.get("main")), None)
        before_dps, after_dps = _dps(main.get("stats")), _dps((then or {}).get("stats"))
        if then and _skill_name(then) == _skill_name(main) and before_dps:
            out["effect_on_main_skill"] = {
                "skill": _skill_name(main), "dps_before": round(before_dps), "dps_after": round(after_dps), "dps_percent": _percent(after_dps, before_dps),
            }
    out["note"] = _NOTE
    return {k: v for k, v in out.items() if v is not None}
