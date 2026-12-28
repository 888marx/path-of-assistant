from __future__ import annotations

import asyncio
import json
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

import app.main as main_mod
from app.build_guide import (
    fetch_guide_from_url,
    parse_maxroll_planner_payload,
    parse_mobalytics_build_as_guide,
)
from app.sessions import SessionStore


SAMPLE_MAXROLL_PAYLOAD = {
    "name": "Boneshatter Titan Guide",
    "data": json.dumps(
        {
            "items": {
                "10": {
                    "base": "Metadata/Items/Armours/Boots/FourBootsStr5",
                    "rarity": "rare",
                    "stats": {
                        "explicit": {
                            "base_movement_velocity_+%": 25,
                            "base_maximum_life": 80,
                            "base_fire_damage_resistance_%": 30,
                        },
                        "implicit": {},
                    },
                },
                "11": {
                    "base": "Metadata/Items/Amulets/FourAmulet4",
                    "name": "Astramentis",
                    "rarity": "unique",
                    "stats": {"explicit": {"additional_all_attributes": 60}},
                },
            },
            "profiles": [
                {
                    "name": "Endgame",
                    "equipment": {
                        "variants": [
                            {
                                "name": "Endgame",
                                "items": {"Boots": 10, "Amulet": 11},
                                "slotMetadata": {
                                    "Boots": {
                                        "minLevel": 65,
                                        "notes": {
                                            "root": {
                                                "children": [
                                                    {
                                                        "type": "paragraph",
                                                        "children": [
                                                            {"type": "text", "text": "Prioritize movespeed and res."}
                                                        ],
                                                    }
                                                ]
                                            }
                                        },
                                    }
                                },
                            }
                        ]
                    },
                    "skills": {
                        "steps": [
                            {
                                "name": "Endgame",
                                "skills": [
                                    {
                                        "gems": [
                                            {"id": "Metadata/Items/Gems/SkillGemBoneshatter"},
                                            {"id": "Metadata/Items/Gems/SupportGemMartialTempo"},
                                        ]
                                    }
                                ],
                            }
                        ]
                    },
                }
            ],
        }
    ),
}


def test_parse_maxroll_planner_payload():
    guide = parse_maxroll_planner_payload(SAMPLE_MAXROLL_PAYLOAD)
    assert guide["name"] == "Boneshatter Titan Guide"
    assert len(guide["stages"]) == 1
    stage = guide["stages"][0]
    assert stage["name"] == "Endgame"

    boots = stage["slots"]["boots"][0]
    assert boots["levels"] == [65, 100]
    assert boots["wants"] == ["Movement Speed", "Maximum Life", "Fire Resistance"]
    assert boots["notes"] == ["Prioritize movespeed and res."]

    amulet = stage["slots"]["amulet"][0]
    assert amulet["unique"] == "Astramentis"
    assert amulet["wants"] == ["All Attributes"]
    assert len(stage["skills"]) == 1


def test_parse_mobalytics_build_as_guide():
    parsed = {
        "title": "Poisonburst Acolyte",
        "variants": [
            {
                "title": "Endgame",
                "items": [
                    {
                        "slot": "belt",
                        "name": "Coward's Legacy",
                        "base_type": "Mail Belt",
                        "is_unique": True,
                        "modifiers": ["+20% to Chaos Resistance", "Rune: Desert Rune"],
                    }
                ],
                "skills": [{"name": "Poisonburst Arrow", "supports": ["Fork", "Deadly Poison II"]}],
            }
        ],
    }
    guide = parse_mobalytics_build_as_guide(parsed)
    assert guide["name"] == "Poisonburst Acolyte"
    belt = guide["stages"][0]["slots"]["belt"][0]
    assert belt["unique"] == "Coward's Legacy"
    assert belt["wants"] == ["+20% to Chaos Resistance"]
    assert guide["stages"][0]["skills"][0]["supports"] == ["Fork", "Deadly Poison II"]


def test_fetch_guide_from_url_rejects_unknown_domain():
    with pytest.raises(ValueError, match="Maxroll"):
        asyncio.run(fetch_guide_from_url("https://example.com/guide"))


def test_fetch_guide_from_url_maxroll_guide_html():
    html_resp = MagicMock()
    html_resp.raise_for_status = MagicMock()
    html_resp.text = (
        "<html><head><title>Boneshatter Titan - Maxroll</title></head>"
        "<body><a href='https://maxroll.gg/poe2/planner/2c1df0yv'>Planner</a></body></html>"
    )
    json_resp = MagicMock()
    json_resp.raise_for_status = MagicMock()
    json_resp.json = MagicMock(return_value=SAMPLE_MAXROLL_PAYLOAD)

    client = AsyncMock()
    client.get = AsyncMock(side_effect=[html_resp, json_resp])
    cm = AsyncMock()
    cm.__aenter__.return_value = client
    cm.__aexit__.return_value = False

    with patch("app.build_guide.httpx.AsyncClient", return_value=cm):
        guide = asyncio.run(
            fetch_guide_from_url("https://maxroll.gg/poe2/build-guides/boneshatter-titan-leveling-guide")
        )
    assert guide["name"] == "Boneshatter Titan Guide"
    assert "boots" in guide["stages"][0]["slots"]


def test_build_guide_url_endpoint(monkeypatch, tmp_path):
    store = SessionStore(tmp_path / "s.db")
    monkeypatch.setattr(main_mod, "session_store", store)
    session = store.create_session(loaded_build={"level": 70, "variants": [{"items": [], "skills": []}]})
    fake_guide = parse_maxroll_planner_payload(SAMPLE_MAXROLL_PAYLOAD)

    with patch("app.main.fetch_guide_from_url", new=AsyncMock(return_value=fake_guide)):
        client = TestClient(main_mod.app)
        resp = client.post(
            "/api/build-guide/url",
            json={"session_id": session["id"], "url": "https://maxroll.gg/poe2/planner/2c1df0yv"},
        )
    assert resp.status_code == 200
    body = resp.json()["guide"]
    assert body["name"] == "Boneshatter Titan Guide"
    assert "boots" in body["slots"]
