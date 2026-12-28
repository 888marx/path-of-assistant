from __future__ import annotations

import xml.etree.ElementTree as ET

from app.pob_parser import (
    decode_pob_xml,
    encode_pob_xml,
    find_local_pob2_builds,
    normalize_pob_xml,
    parse_pob_xml,
    pick_preferred_local_build,
)


SOLVED_SAMPLE_XML = """<?xml version="1.0" encoding="UTF-8"?>
<PathOfBuilding2>
\t<Build targetVersion="0_1" level="91" className="Monk" ascendClassName="Acolyte of Chayula" mainSocketGroup="1" />
\t<Tree activeSpec="1">
\t\t<Spec treeVersion="1_0" classId="10" ascendClassId="3" nodes="52395" masteryEffects="{52395,664}" />
\t</Tree>
\t<Skills activeSkillSet="1">
\t\t<SkillSet id="1">
\t\t\t<Skill enabled="true" mainActiveSkill="1">
\t\t\t\t<Gem nameSpec="Poisonburst Arrow" skillId="PoisonBurstArrowPlayer" level="20" quality="20" enabled="true" />
\t\t\t</Skill>
\t\t</SkillSet>
\t</Skills>
\t<Items activeItemSet="1" weaponSet="1">
\t\t<Item id="1">
\t\t\t<ModRange id="1" range="0.5" />
\t\t\t<ModRange id="2" range="0.5" />
\t\t\tRarity: RARE
Spirit Bane
Warmonger Bow
Unique ID: abc123
Base ID: Metadata/Items/Weapons/TwoHandWeapons/Bows/FourBow8Endgame
Rare Name Word IDs: 1,2
Item Level: 79
Quality: 20
Sockets: S S
Rune: Countess Seske's Rune of Archery
LevelReq: 77
Implicits: 1
{enchant}{rune}{augment:Rune}{stats:{"number_of_additional_arrows":1}}Bow Attacks fire an additional Arrow
{tags:physical_damage}{mod:prefixes1}168% increased Physical Damage
\t\t</Item>
\t\t<ItemSet id="1" title="Default" weaponSet="1">
\t\t\t<Slot name="Weapon 1" itemId="1" />
\t\t</ItemSet>
\t</Items>
</PathOfBuilding2>
"""


def test_normalize_pob_xml_adds_variant_override_from_mastery_effects():
    normalized = normalize_pob_xml(SOLVED_SAMPLE_XML)
    root = ET.fromstring(normalized)
    overrides = root.findall(".//Tree/Spec/Overrides/VariantOverride")
    assert [(o.attrib["nodeId"], o.attrib["effectId"]) for o in overrides] == [("52395", "664")]
    # Running a second time is idempotent
    assert normalize_pob_xml(normalized) == normalized


def test_parse_pob_xml_reads_items_with_leading_modrange_children():
    parsed = parse_pob_xml(SOLVED_SAMPLE_XML)
    items = parsed["variants"][0]["items"]
    assert len(items) == 1
    bow = items[0]
    assert bow["name"] == "Spirit Bane"
    assert bow["base_type"] == "Warmonger Bow"
    assert bow["quality"] == 20
    assert bow["sockets"] == 2
    assert bow["runes"] == ["Countess Seske's Rune of Archery"]
    assert "Bow Attacks fire an additional Arrow" in bow["modifiers"]
    assert "168% increased Physical Damage" in bow["modifiers"]
    assert not any(m.startswith(("Base ID:", "Rare Name Word IDs:")) for m in bow["modifiers"])


def test_encode_and_decode_pob_xml_roundtrip():
    code = encode_pob_xml(SOLVED_SAMPLE_XML)
    assert decode_pob_xml(code).strip() == SOLVED_SAMPLE_XML.strip()


def test_pick_preferred_local_build_matches_character_or_falls_back_to_newest():
    builds = [
        {"name": "NewestBuild", "path": "/builds/NewestBuild.xml", "modified_ts": 200.0},
        {"name": "MyMonk", "path": "/builds/MyMonk.xml", "modified_ts": 100.0},
    ]
    assert pick_preferred_local_build(builds, "MyMonk") == builds[1]
    assert pick_preferred_local_build(builds, "OtherChar") == builds[0]
    assert pick_preferred_local_build(builds, "") == builds[0]
    assert pick_preferred_local_build([], "MyMonk") is None


def test_find_local_pob2_builds_discovers_portable_builds_dir(tmp_path, monkeypatch):
    builds_dir = tmp_path / "Builds"
    builds_dir.mkdir()
    sample = builds_dir / "PortableHero.xml"
    sample.write_text(SOLVED_SAMPLE_XML, encoding="utf-8")
    monkeypatch.setattr("app.pob_engine.find_pob2_install", lambda: tmp_path)
    found = find_local_pob2_builds()
    assert any(b["path"] == str(sample) for b in found)
