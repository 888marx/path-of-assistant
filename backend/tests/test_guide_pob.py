from __future__ import annotations

import json
import xml.etree.ElementTree as ET

import pytest
from fastapi.testclient import TestClient

import app.main as main_mod
from app.build_guide import parse_guide
from app.guide_pob import build_guide_pob_xml, encode_pob_code, simulate_guide_stage
from app.pob_engine import find_pob2_install, pob_engine
from app.pob_parser import decode_pob_xml, parse_pob_xml
from app.sessions import SessionStore


def _sample_monk_guide() -> dict:
    raw = {
        "name": "Poisonburst Arrow Monk Endgame",
        "author": "DropGrifter",
        "link": "https://mobalytics.gg/poe-2/builds/poisonburst-monk",
        "ascendancy": "Monk3",
        "passives": [
            {"id": "55", "level_interval": [1, 100], "weapon_set": 1},
            {"id": "4", "level_interval": [1, 100], "weapon_set": 0},
        ],
        "skills": [
            {
                "id": "Metadata/Items/Gems/SkillGemPoisonburstArrow",
                "support_skills": [
                    {"id": "Metadata/Items/Gems/SupportGemMartialTempoTwo"},
                ],
            }
        ],
        "inventory_slots": [
            {
                "inventory_id": "Weapon1",
                "additional_text": "Warmonger Bow\n1. Increased Physical Damage\n2. Added Physical Damage\n3. Attack Speed",
            },
            {
                "inventory_id": "BodyArmour1",
                "additional_text": "Hardleather Coat\n1. High Evasion\n2. Deflection\n3. Maximum Life\n4. Fire and Cold Resistance",
            },
            {
                "inventory_id": "Belt1",
                "unique_name": "Coward's Legacy",
            },
            {
                "inventory_id": "Helm1",
                "additional_text": "Ancestral Tiara\n1. Energy Shield\n2. Maximum Life\n3. Lightning Resistance",
            },
        ],
    }
    return parse_guide("poisonburst.build", json.dumps(raw).encode())


def test_build_guide_pob_xml_and_code_roundtrip():
    guide = _sample_monk_guide()
    xml_text, meta = build_guide_pob_xml(guide, stage_idx=0, level=90)

    assert meta["class_name"] == "Monk"
    assert meta["ascendancy"] == "Acolyte of Chayula"
    assert meta["passives_resolved"] == 2
    assert meta["author"] == "DropGrifter"
    assert "Body Armour" in meta["estimated_slots"]

    root = ET.fromstring(xml_text)
    spec = root.find("./Tree/Spec")
    assert spec is not None
    assert spec.attrib["classInternalId"] == "10"
    assert spec.attrib["ascendancyInternalId"] == "Monk3"
    assert "55" in spec.attrib["nodes"].split(",")
    ws1 = spec.find("WeaponSet1")
    assert ws1 is not None
    assert ws1.attrib["nodes"] == "55"

    code = encode_pob_code(xml_text)
    decoded = decode_pob_xml(code)
    parsed = parse_pob_xml(decoded)
    assert parsed["class_name"] == "Monk"
    assert parsed["ascendancy"] == "Acolyte of Chayula"
    slots = {it["slot"] for it in parsed["variants"][0]["items"]}
    assert {"mainHand", "body", "belt", "helmet"} <= slots
    assert parsed["variants"][0]["skills"][0]["name"] == "Poisonburst Arrow"


def test_simulate_guide_endpoint_without_pob_engine(monkeypatch, tmp_path):
    store = SessionStore(tmp_path / "s.db")
    monkeypatch.setattr(main_mod, "session_store", store)

    class _NoEngine:
        def available(self) -> bool:
            return False

    monkeypatch.setattr(main_mod, "pob_engine", _NoEngine())
    session = store.create_session(env_key="pob2://test", loaded_build={"level": "90"})
    client = TestClient(main_mod.app)

    # No guide attached yet -> 404
    assert client.post("/api/build-guide/simulate", json={"session_id": session["id"]}).status_code == 404

    store.set_guide(session, _sample_monk_guide())
    resp = client.post("/api/build-guide/simulate", json={"session_id": session["id"]})
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["pob_simulated"] is False
    assert isinstance(body["pob_code"], str) and len(body["pob_code"]) > 40
    assert decode_pob_xml(body["pob_code"]).startswith("<?xml")
    assert body["meta"]["ascendancy"] == "Acolyte of Chayula"


@pytest.mark.skipif(find_pob2_install() is None, reason="Path of Building 2 is not installed")
def test_simulate_guide_live_pob2():
    guide = _sample_monk_guide()
    try:
        res = simulate_guide_stage(guide, pob_engine, stage_idx=0, level=90)
    finally:
        pob_engine.shutdown()

    assert res["ok"] is True
    assert res["pob_simulated"] is True, f"PoB2 failed: {res.get('pob_error')}"
    assert res["stats"]["offence"]["dps"] > 0
    assert res["stats"]["defence"]["life"] > 0
    assert "Belt" in res["meta"]["exact_uniques"]
    decoded = decode_pob_xml(res["pob_code"])
    assert "<PathOfBuilding2>" in decoded
    assert "<PlayerStat " in decoded


def test_clean_unique_block_handles_versioned_base_types():
    from app.guide_pob import _clean_unique_block

    raw = (
        "Pragmatism\n"
        "{version:1}Explorer Armour\n"
        "{version:2}Maji Platemail\n"
        "Version: Pre 1.0.0\n"
        "Version: Current\n"
        "Implicits: 0\n"
        "(200-260)% increased Armour and Evasion\n"
        "+(10-20)% to all Elemental Resistances\n"
    )
    parsed = _clean_unique_block(raw)
    assert parsed is not None
    name, item_text = parsed
    assert name == "Pragmatism"
    lines = item_text.splitlines()
    assert lines[0] == "Rarity: UNIQUE"
    assert lines[1] == "Pragmatism"
    assert lines[2] == "Maji Platemail"
    assert lines[3] == "Implicits: 0"
    assert "230% increased Armour and Evasion" in item_text
    assert "Explorer Armour" not in item_text


def test_shared_nodes_excluded_from_weapon_sets_and_attribute_overrides_emitted():
    guide = {
        "name": "Bridge Test",
        "stage": 0,
        "stages": [
            {
                "name": "Endgame",
                "class_name": "Monk",
                "ascendancy": "Acolyte of Chayula",
                "passives": [
                    {"id": "32701", "raw_id": "dexterity39", "levels": [0, 100], "weapon_set": 0},
                    {"id": "32701", "raw_id": "dexterity39", "levels": [0, 100], "weapon_set": 1},
                    {"id": "17088", "raw_id": "intelligence7", "levels": [0, 100], "weapon_set": 0},
                    {"id": "17088", "raw_id": "intelligence7", "levels": [0, 100], "weapon_set": 1},
                    {"id": "55", "raw_id": "ailments38", "levels": [0, 100], "weapon_set": 1},
                ],
                "slots": {},
                "skills": [],
            }
        ],
    }
    xml_text, _ = build_guide_pob_xml(guide, stage_idx=0, level=91)
    root = ET.fromstring(xml_text)
    spec = root.find("./Tree/Spec")
    assert spec is not None
    ws1 = spec.find("WeaponSet1")
    assert ws1 is not None
    assert ws1.attrib["nodes"] == "55"
    all_nodes = set(spec.attrib["nodes"].split(","))
    # Endgame campaign Spirit quest nodes included for level >= 65
    assert {"14354", "46213", "55625"} <= all_nodes
    ao = spec.find("./Overrides/AttributeOverride")
    assert ao is not None
    assert "32701" in ao.attrib.get("dexNodes", "").split(",")
    assert "17088" in ao.attrib.get("intNodes", "").split(",")


def test_concrete_mobalytics_mods_are_tagged_guide_mods_not_estimated():
    raw = {
        "name": "Exact Rare Guide",
        "ascendancy": "Monk3",
        "passives": [{"id": "55", "level_interval": [0, 100], "weapon_set": 0}],
        "inventory_slots": [
            {
                "inventory_id": "Weapon1",
                "additional_text": (
                    "Fanatic Bow\n"
                    "1. +31 to Dexterity\n"
                    "2. 165% increased Physical Damage\n"
                    "3. Adds 21 to 36 Physical Damage\n"
                    "4. +2 to Level of all Attack Skills\n"
                ),
            },
            {
                "inventory_id": "Offhand1",
                "additional_text": (
                    "Visceral Quiver\n"
                    "1. Bow Attacks have +41% Surpassing chance to fire an additional Projectile\n"
                    "2. Adds 12 to 22 Physical Damage to Attacks\n"
                    "3. 36% increased Damage with Bow Skills\n"
                ),
            },
        ],
        "skills": [],
    }
    guide = parse_guide("exact.build", json.dumps(raw).encode())
    xml_text, meta = build_guide_pob_xml(guide, stage_idx=0, level=91)
    assert "Weapon 1" in meta["guide_mod_slots"]
    assert "Weapon 2" in meta["guide_mod_slots"]
    assert "Weapon 1" not in meta["estimated_slots"]
    assert "Weapon 2" not in meta["estimated_slots"]
    assert "+31 to Dexterity" in xml_text
    assert "165% increased Physical Damage" in xml_text
    assert "Bow Attacks have +41% Surpassing chance to fire an additional Projectile" in xml_text


def test_pre_v1153_guide_without_passives_key_emits_reupload_caveat():
    old_guide = {
        "name": "Legacy Saved Guide",
        "stage": 0,
        "stages": [
            {"name": "Endgame", "description": "", "slots": {}, "skills": []}
        ],
    }
    _, meta = build_guide_pob_xml(old_guide, stage_idx=0, level=91)
    assert any("re-upload" in c.lower() for c in meta["caveats"])


def test_poisonburst_emits_stat_set_index_child_elements(monkeypatch):
    import app.build_guide as guide_mod
    import app.guide_pob as guide_pob_mod

    monkeypatch.setattr(guide_mod, "find_pob2_install", lambda: None)
    monkeypatch.setattr(
        guide_pob_mod,
        "_load_pob_gems",
        lambda: (
            {
                "poisonburst arrow": {
                    "name": "Poisonburst Arrow",
                    "gameId": "Metadata/Items/Gem/SkillGemPoisonBurstArrow",
                    "grantedEffectId": "PoisonBurstArrowPlayer",
                    "variantId": "PoisonBurstArrow",
                    "additionalStatSet1": "PoisonBurstArrowCloudPlayer",
                    "isSupport": False,
                },
                "deadly poison ii": {
                    "name": "Deadly Poison II",
                    "gameId": "Metadata/Items/Gems/SupportGemDeadlyPoisonTwo",
                    "grantedEffectId": "SupportDeadlyPoisonPlayerTwo",
                    "variantId": "DeadlyPoisonSupportTwo",
                    "additionalStatSet1": "",
                    "isSupport": True,
                },
            },
            {},
        ),
    )

    raw = {
        "name": "Poisonburst Cloud Test",
        "ascendancy": "Monk3",
        "passives": [{"id": "55", "level_interval": [0, 100], "weapon_set": 0}],
        "skills": [
            {
                "id": "Metadata/Items/Gems/SkillGemPoisonburstArrow",
                "support_skills": [
                    {"id": "Metadata/Items/Gems/SupportGemDeadlyPoisonTwo"},
                ],
            }
        ],
        "inventory_slots": [
            {"inventory_id": "Weapon1", "additional_text": "Fanatic Bow\n1. +2 to Level of all Attack Skills"}
        ],
    }
    guide = parse_guide("pb.build", json.dumps(raw).encode())
    xml_text, _ = build_guide_pob_xml(guide, stage_idx=0, level=91)
    root = ET.fromstring(xml_text)
    gem = root.find(".//Gem[@nameSpec='Poisonburst Arrow']")
    assert gem is not None
    assert "statSetIndex" not in gem.attrib
    ss = gem.find("StatSetIndex")
    ssc = gem.find("StatSetCalcsIndex")
    assert ss is not None and ss.attrib == {"grantedEffect": "PoisonBurstArrowPlayer", "index": "2"}
    assert ssc is not None and ssc.attrib == {"grantedEffect": "PoisonBurstArrowPlayer", "index": "2"}


def test_rebalance_attribute_overrides_moves_surplus_nodes_to_deficits():
    from app.guide_pob import _rebalance_attribute_overrides

    dex_ids = [str(100 + i) for i in range(25)]
    xml = (
        '<?xml version="1.0" encoding="UTF-8"?>'
        "<PathOfBuilding2><Tree><Spec>"
        "<Overrides>"
        f'<AttributeOverride dexNodes="{",".join(dex_ids)}" intNodes="200" strNodes="" />'
        "</Overrides></Spec></Tree></PathOfBuilding2>"
    )
    raw_stats = {"Str": 0, "ReqStr": 65, "Dex": 250, "ReqDex": 160, "Int": 85, "ReqInt": 155}
    out = _rebalance_attribute_overrides(xml, raw_stats)
    assert out is not None
    ao = ET.fromstring(out).find("./Tree/Spec/Overrides/AttributeOverride")
    assert ao is not None
    new_str = [x for x in ao.attrib["strNodes"].split(",") if x]
    new_int = [x for x in ao.attrib["intNodes"].split(",") if x]
    new_dex = [x for x in ao.attrib["dexNodes"].split(",") if x]
    # 18 surplus Dex nodes moved (90 pts); donor stays >= ReqDex (250 - 90 = 160)
    assert len(new_str) + len(new_int) - 1 == 18
    assert len(new_dex) == 7
    assert len(new_str) >= 1


@pytest.mark.skipif(find_pob2_install() is None, reason="Path of Building 2 is not installed")
def test_simulate_poisonburst_arrow_reports_poison_dps():
    raw = {
        "name": "Poisonburst Live",
        "ascendancy": "Monk3",
        "passives": [{"id": "55", "level_interval": [0, 100], "weapon_set": 0}],
        "skills": [
            {
                "id": "Metadata/Items/Gems/SkillGemPoisonburstArrow",
                "support_skills": [
                    {"id": "Metadata/Items/Gems/SupportGemDeadlyPoisonTwo"},
                ],
            }
        ],
        "inventory_slots": [
            {
                "inventory_id": "Weapon1",
                "additional_text": "Fanatic Bow\n1. 165% increased Physical Damage\n2. Adds 21 to 36 Physical Damage",
            }
        ],
    }
    guide = parse_guide("pb_live.build", json.dumps(raw).encode())
    try:
        res = simulate_guide_stage(guide, pob_engine, stage_idx=0, level=91)
    finally:
        pob_engine.shutdown()
    assert res["pob_simulated"] is True
    assert float((res["stats"].get("raw") or {}).get("PoisonDPS") or 0) > 0
