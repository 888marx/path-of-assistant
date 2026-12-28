"""Tests for 3-tier automatic PoB2-weighted trade search."""

from __future__ import annotations

import asyncio
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.weighted_trade import tiered_slot_trade_search


def _fake_weigh_result() -> dict:
    return {
        "query": {
            "filters": {
                "type_filters": {"filters": {"category": {"option": "weapon.bow"}}},
                "req_filters": {"filters": {"lvl": {"max": 91}}},
            },
            "stats": [{"value": {"min": 100.0}}],
        },
        "mods": [
            {"id": "explicit.stat_1", "text": "+# to Level of all Projectile Skills", "weight": 40, "gain": 80},
            {"id": "explicit.stat_2", "text": "#% increased Physical Damage", "weight": 10, "gain": 70},
            {"id": "explicit.stat_3", "text": "Adds # to # Physical Damage", "weight": 5, "gain": 60},
            {"id": "explicit.stat_4", "text": "#% increased Attack Speed", "weight": 8, "gain": 50},
            {"id": "explicit.stat_5", "text": "+# to maximum Life", "weight": 4, "gain": 40},
            {"id": "explicit.stat_6", "text": "+#% to Fire Resistance", "weight": 3, "gain": 35},
            {"id": "explicit.stat_7", "text": "+#% to Cold Resistance", "weight": 3, "gain": 30},
            {"id": "explicit.stat_8", "text": "#% increased Movement Speed", "weight": 6, "gain": 25},
        ],
    }


def test_tiered_slot_trade_search_builds_9_links():
    recorded_specs: list[dict] = []

    async def fake_build_link(spec: dict) -> dict:
        recorded_specs.append(spec)
        return {
            "url": f"https://www.pathofexile.com/trade2/search/poe2/Test?max={spec['max_price']}&cur={spec['currency']}",
            "unresolved": [],
        }

    tiers = [
        {"label": "Budget", "max_price": 15, "currency": "exalted"},
        {"label": "Mid-Tier", "max_price": 2, "currency": "divine"},
        {"label": "Endgame", "max_price": 10, "currency": "divine"},
    ]

    with patch("app.weighted_trade.pob_engine.trade_weights", return_value=_fake_weigh_result()):
        res = asyncio.run(
            tiered_slot_trade_search("<xml/>", "Weapon 1", tiers, fake_build_link, league="Standard")
        )

    assert res["ok"] is True
    assert res["slot"] == "Weapon 1"
    assert res["category"] == "weapon.bow"
    assert len(res["tiers"]) == 3
    assert len(recorded_specs) == 9

    for tier_res, tier_in in zip(res["tiers"], tiers):
        assert tier_res["label"] == tier_in["label"]
        assert tier_res["max_price"] == tier_in["max_price"]
        assert tier_res["currency"] == tier_in["currency"]
        assert [p["id"] for p in tier_res["possibilities"]] == ["balanced", "offense", "defence"]
        assert all(p["url"] for p in tier_res["possibilities"])

    assert all(spec["league"] == "Standard" for spec in recorded_specs)
    # Offense and Defence presets emphasize distinct mods
    first_tier = res["tiers"][0]["possibilities"]
    assert any("Physical" in m or "Projectile" in m for m in first_tier[1]["target_mods"])
    assert any("Life" in m or "Resistance" in m or "Movement Speed" in m for m in first_tier[2]["target_mods"])


def test_tiered_trade_search_endpoint():
    from app.main import app

    client = TestClient(app)

    async def fake_link(spec: dict) -> dict:
        return {"url": f"https://www.pathofexile.com/trade2/search/poe2/Test?p={spec['max_price']}", "unresolved": []}

    fake_session = {"id": "sess-1", "loaded_build": {"pob_xml_path": "/tmp/fake.xml"}}
    with (
        patch("app.main.session_store.get_session", return_value=fake_session),
        patch("app.main.read_build_xml", return_value="<PathOfBuilding2/>"),
        patch("app.weighted_trade.pob_engine.trade_weights", return_value=_fake_weigh_result()),
        patch("app.main.build_trade_search_link", new=fake_link),
    ):
        resp = client.post(
            "/api/trade/tiered-search",
            json={
                "session_id": "sess-1",
                "slot": "Weapon 1",
                "tiers": [
                    {"label": "Budget", "max_price": 15, "currency": "exalted"},
                    {"label": "Mid", "max_price": 2, "currency": "divine"},
                    {"label": "End", "max_price": 10, "currency": "divine"},
                ],
            },
        )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert len(body["tiers"]) == 3
    assert all(len(t["possibilities"]) == 3 for t in body["tiers"])
