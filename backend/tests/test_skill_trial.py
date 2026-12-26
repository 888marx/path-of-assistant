"""A skill the build does not have is calculated in a copy of it instead of being called incalculable."""

import json
import xml.etree.ElementTree as ET

import pytest

from app import skill_trial
from app.agent import BASE_SYSTEM_PROMPT, _describe_agy_tool
from app.pob_engine import PobEngine, find_pob2_install
from scripts import poe2_tool

GEMS = [
    {"id": "G/Arrow", "name": "Lightning Arrow", "skill_id": "ArrowPlayer", "types": ["Attack"], "max_level": 20},
    {"id": "G/Freezing", "name": "Freezing Salvo", "skill_id": "FreezingPlayer", "types": ["Attack"], "max_level": 20},
    {"id": "G/Magnetic", "name": "Magnetic Salvo", "skill_id": "MagneticPlayer", "types": ["Attack"], "max_level": 20,
     "parts": ["Impact", "Explosion"], "description": "Needs lingering arrows", "weapon": "Bow"},
    {"id": "G/Mark", "name": "Voltaic Mark", "skill_id": "MarkPlayer", "types": ["Mark"], "max_level": 20},
    {"id": "G/Slam", "name": "Hidden Slam", "types": ["Attack"], "hidden": True},
    *(
        {"id": f"S/{name}", "name": name, "support": True, "tier": 1, "family": [name], "require": ["Attack"], "effects": [text]}
        for name, text in (("More", "more Damage"), ("Speed", "more Speed"), ("Freeze", "Freeze"), ("Move", "usable after you have moved"))
    ),
]
MORE = {"More": 1.3, "Speed": 1.2, "Move": 2.0}
BASE = {"Lightning Arrow": 1000, "Freezing Salvo": 500, "Magnetic Salvo": 100}

BUILD = """<PathOfBuilding2><Build mainSocketGroup="1"/><Skills activeSkillSet="2">
<SkillSet id="1"><Skill enabled="true"><Gem nameSpec="Unused" level="1"/></Skill></SkillSet>
<SkillSet id="2">
<Skill enabled="true" set1="true" set2="false" set3="true"><Gem gemId="G/Arrow" nameSpec="Lightning Arrow" level="13"/><Gem gemId="S/More" nameSpec="More" level="1"/></Skill>
<Skill enabled="true" set1="false" set2="true" set3="true"><Gem gemId="G/Freezing" nameSpec="Freezing Salvo" level="12"/><Gem gemId="S/Freeze" nameSpec="Freeze" level="1"/><Gem gemId="S/Speed" nameSpec="Speed" level="1"/></Skill>
</SkillSet></Skills></PathOfBuilding2>"""


class FakePob:
    """Reads the skills from the XML it is given; the Voltaic Mark raises the main skill's damage."""

    def _groups(self, xml):
        root = ET.fromstring(xml)
        return [s for s in root.iter("SkillSet") if s.get("id") == "2"][0].findall("Skill")

    def _stats(self, names, part="1", marked=False):
        dps = BASE.get(names[0], 0) * (2 if part == "2" else 1) * (1.1 if marked and names[0] == "Lightning Arrow" else 1)
        for name in names[1:]:
            dps *= MORE.get(name, 1)
        return {"CombinedDPS": dps, "AverageDamage": dps, "Speed": 1.0, "Dex": 50, "ReqDex": 80} if dps else {}

    def skill_details(self, xml):
        groups = self._groups(xml)
        marked = "Voltaic Mark" in xml
        out = []
        for index, group in enumerate(groups, 1):
            gems = group.findall("Gem")
            part = next((s.get("index") for s in group.iter("StatSetIndex")), "1")
            names = [g.get("nameSpec") for g in gems]
            out.append({
                "index": index, "main": index == 1, "enabled": True, "stats": self._stats(names, part, marked),
                "gems": [{"name": n, "support": i > 0, "enabled": True, "level": int(gems[i].get("level"))} for i, n in enumerate(names)],
            })
        return out

    def try_supports(self, xml, group, variants, _budget):
        element = self._groups(xml)[group - 1]
        names = [g.get("nameSpec") for g in element.findall("Gem")]
        part = next((s.get("index") for s in element.iter("StatSetIndex")), "1")
        return {
            "base": self._stats(names, part),
            "results": [self._stats([*names, *(c["gem"].removeprefix("S/") for c in v)], part) for v in variants],
        }


@pytest.fixture(autouse=True)
def _gems(monkeypatch):
    monkeypatch.setattr(skill_trial, "load_gems", lambda: GEMS)


def test_a_skill_that_is_not_in_the_build_gets_numbers_for_each_part_with_its_best_supports():
    out = skill_trial.try_skill(BUILD, FakePob(), "magnetic salvo", "Freezing Salvo")
    assert out["ok"] and out["in_build"] is False and out["level"] == 12 and out["support_sockets"] == 2
    assert [g["name"] for g in out["with_best_supports"]["supports"]] == ["More", "Speed"]
    assert [(p["part"], p["dps"]) for p in out["with_best_supports"]["parts"]] == [("Impact", 156), ("Explosion", 312)]
    assert [g["name"] for g in out["only_under_a_condition"]] == ["Move"]
    assert out["instead_of"]["skill"] == "Freezing Salvo" and out["instead_of"]["dps"] == 600
    same = out["with_the_replaced_skills_supports"]
    assert (same["part"], same["supports"], same["dps"]) == ("Explosion", ["Freeze", "Speed"], 240)
    assert out["missing_attributes"] == {"dexterity": {"needed": 80, "has": 50}}
    assert out["effect_on_main_skill"]["dps_percent"] == 0


def test_a_skill_without_damage_is_judged_by_what_it_does_to_the_main_skill():
    out = skill_trial.try_skill(BUILD, FakePob(), "Voltaic Mark")
    assert "no_damage" in out and "with_best_supports" not in out and "instead_of" not in out
    assert out["effect_on_main_skill"]["dps_percent"] == 10.0


def test_the_copy_replaces_or_adds_only_in_the_active_skill_set():
    gem = GEMS[2]
    replaced = ET.fromstring(skill_trial.build_with_skill(BUILD, gem, 12, [GEMS[5]], part=2, replace_index=2))
    one, two = replaced.find("Skills").findall("SkillSet")
    assert len(one.findall("Skill")) == 1 and len(two.findall("Skill")) == 2
    group = two.findall("Skill")[1]
    assert [g.get("nameSpec") for g in group.findall("Gem")] == ["Magnetic Salvo", "More"] and group.get("set1") == "false"
    assert group.find("Gem/StatSetIndex").attrib == {"grantedEffect": "MagneticPlayer", "index": "2"}
    added = ET.fromstring(skill_trial.build_with_skill(BUILD, gem, 12, like_index=1)).find("Skills").findall("SkillSet")[1]
    assert len(added.findall("Skill")) == 3 and added.findall("Skill")[2].get("set2") == "false"


def test_unknown_names_are_reported_with_what_there_is():
    assert skill_trial.try_skill(BUILD, FakePob(), "Salvo")["similar"] == ["Freezing Salvo", "Magnetic Salvo"]
    assert skill_trial.try_skill(BUILD, FakePob(), "Hidden Slam")["error"] == "unknown_skill"
    assert skill_trial.try_skill(BUILD, FakePob(), "Magnetic Salvo", "Fireball")["skills"] == ["Lightning Arrow", "Freezing Salvo"]


def test_support_gems_falls_back_to_a_trial_for_a_skill_the_build_lacks(monkeypatch, capsys):
    monkeypatch.setattr(poe2_tool, "stored_build_xml", lambda _id: BUILD)
    monkeypatch.setattr(poe2_tool, "support_advice", lambda *_: {"ok": False, "error": "unknown_skill"})
    monkeypatch.setattr(poe2_tool, "try_skill", lambda xml, _engine, skill, max_tier=None: {"ok": True, "skill": skill, "same": xml == BUILD})
    monkeypatch.setattr("sys.argv", ["poe2_tool.py", "support-gems", "--id", "x", "--skill", "Magnetic Salvo"])
    poe2_tool.main()
    assert json.loads(capsys.readouterr().out) == {"ok": True, "skill": "Magnetic Salvo", "same": True}


def test_the_chat_must_calculate_a_skill_before_it_calls_it_incalculable():
    assert "NEVER say that such a skill cannot be calculated" in BASE_SYSTEM_PROMPT
    assert "never say PoB2 does not calculate it" in BASE_SYSTEM_PROMPT
    command = {"command": "python scripts/poe2_tool.py try-skill --id x --skill y"}
    assert _describe_agy_tool("run_command", command) == "Trying the skill in Path of Building 2..."


@pytest.mark.skipif(find_pob2_install() is None, reason="Path of Building 2 is not installed")
def test_real_pob2_calculates_a_skill_the_build_does_not_have(monkeypatch):
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>\n<PathOfBuilding2>'
        '<Build level="50" className="Sorceress" ascendClassName="None" targetVersion="0_1" mainSocketGroup="1"/><Items/>'
        '<Skills activeSkillSet="1"><SkillSet id="1"><Skill enabled="true" mainActiveSkill="1">'
        '<Gem enabled="true" level="10" quality="0" nameSpec="Spark"/></Skill></SkillSet></Skills><Tree/><Config/></PathOfBuilding2>'
    )
    engine = PobEngine()
    try:
        gems = engine.all_gems()
        monkeypatch.setattr(skill_trial, "load_gems", lambda: gems)
        out = skill_trial.try_skill(xml, engine, "Ice Nova", "Spark", max_tier=1)
        assert out["ok"] and out["level"] == 10 and out["instead_of"]["dps"] > 0
        assert max(p["dps"] for p in out["with_best_supports"]["parts"]) > 0 and out["with_best_supports"]["supports"]
        assert next(g for g in gems if g["name"] == "Magnetic Salvo")["parts"] == ["Impact", "Explosion"]
    finally:
        engine.shutdown()
