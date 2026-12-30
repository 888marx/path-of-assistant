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
