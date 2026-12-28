from __future__ import annotations

import asyncio
from unittest.mock import AsyncMock, MagicMock, patch

from fastapi.testclient import TestClient

import app.main as main_mod
from app.live_trade_ranker import listing_to_pob_text, rank_live_listings


SAMPLE_LISTING_A = {
    "id": "listing-a",
    "listing": {
        "price": {"amount": 2, "currency": "divine"},
        "account": {"lastCharacterName": "SellerOne"},
        "whisper": "@SellerOne Hi, I would like to buy your item A",
    },
    "item": {
        "name": "Gale Fang",
        "baseType": "Toxic Quiver",
        "rarity": "RARE",
        "ilvl": 82,
        "properties": [{"name": "Quality", "values": [["+20%", 1]]}],
        "implicitMods": ["+25% increased Poison Magnitude"],
        "fracturedMods": ["+2 to Level of all Projectile Skills"],
        "explicitMods": ["40% increased Damage with Bow Skills"],
        "craftedMods": ["+15% increased Attack Speed"],
    },
}

SAMPLE_LISTING_B = {
    "id": "listing-b",
    "listing": {
        "price": {"amount": 1, "currency": "divine"},
        "account": {"name": "SellerTwo"},
        "whisper": "@SellerTwo Hi, I would like to buy your item B",
    },
    "item": {
        "name": "Iron Wall",
        "baseType": "Toxic Quiver",
        "rarity": "RARE",
        "explicitMods": ["+95 to maximum Life", "+35% to Fire Resistance"],
    },
}


def test_listing_to_pob_text_formats_all_mod_types():
    text = listing_to_pob_text(SAMPLE_LISTING_A)
    assert "Rarity: RARE" in text
    assert "Gale Fang" in text
    assert "Toxic Quiver" in text
    assert "Quality: +20%" in text
    assert "Item Level: 82" in text
    assert "Implicits: 1" in text
    assert "+25% increased Poison Magnitude" in text
    assert "{fractured}+2 to Level of all Projectile Skills" in text
    assert "40% increased Damage with Bow Skills" in text
    assert "{crafted}+15% increased Attack Speed" in text


def _make_fake_engine():
    engine = MagicMock()

    def compare_item(_xml, item_text):
        if "Gale Fang" in item_text:
            return {
                "base": {"CombinedDPS": 1000, "TotalEHP": 10000},
                "slots": [
                    {
                        "slot": "Weapon 2",
                        "equipped": "Old Quiver",
                        "dps": 1200,
                        "ehp": 10200,
                        "stats": {"CombinedDPS": 1200, "TotalEHP": 10200, "Life": 1850},
                    }
                ],
            }
        return {
            "base": {"CombinedDPS": 1000, "TotalEHP": 10000},
            "slots": [
                {
                    "slot": "Weapon 2",
                    "equipped": "Old Quiver",
                    "dps": 1030,
                    "ehp": 11500,
                    "stats": {"CombinedDPS": 1030, "TotalEHP": 11500, "Life": 1950},
                }
            ],
        }

    engine.compare_item = compare_item
    return engine


def test_rank_live_listings_sorts_by_focus():
    fake_filters = {
        "category": "Quiver",
        "weighted_sum": {
            "min": 5,
            "mods": [
                {"text": "+2 to Level of all Projectile Skills", "gain": 12},
                {"text": "increased Damage with Bow Skills", "gain": 8},
                {"text": "to maximum Life", "gain": 6},
                {"text": "to Fire Resistance", "gain": 5},
            ],
        },
    }
    fake_fetch = {
        "ok": True,
        "query_id": "abc123",
        "league": "Conquerors of Wraeclast",
        "url": "https://www.pathofexile.com/trade2/search/poe2/Conquerors%20of%20Wraeclast/abc123",
        "total": 42,
        "listings": [SAMPLE_LISTING_A, SAMPLE_LISTING_B],
        "disclosure": "Test disclosure",
        "warnings": [],
    }
    engine = _make_fake_engine()

    with (
        patch("app.live_trade_ranker._weigh", return_value=(fake_filters, "")),
        patch("app.live_trade_ranker.fetch_trade_listings", new=AsyncMock(return_value=fake_fetch)),
        patch(
            "app.live_trade_ranker._slot_row",
            side_effect=lambda res, entry: {
                "verdict": "better",
                "dps_before": 1000,
                "dps_after": entry["dps"],
                "dps_pct": round((entry["dps"] - 1000) / 10, 1),
                "ehp_before": 10000,
                "ehp_after": entry["ehp"],
                "ehp_pct": round((entry["ehp"] - 10000) / 100, 1),
                "changes": {},
            },
        ),
    ):
        off = asyncio.run(
            rank_live_listings("<xml/>", "Weapon 2", "offense", 5, "divine", engine)
        )
        defn = asyncio.run(
            rank_live_listings("<xml/>", "Weapon 2", "defence", 5, "divine", engine)
        )
        bal = asyncio.run(
            rank_live_listings("<xml/>", "Weapon 2", "balanced", 5, "divine", engine)
        )

    assert off["ok"] is True
    assert off["ranked"][0]["name"] == "Gale Fang"
    assert defn["ranked"][0]["name"] == "Iron Wall"
    assert bal["ranked"][0]["name"] == "Gale Fang"  # +20 + 2 = 22 > +3 + 15 = 18


def test_rank_listings_endpoint_passes_disabled_error(monkeypatch):
    monkeypatch.setattr(
        main_mod.session_store,
        "get_session",
        lambda sid: {"id": sid, "loaded_build": {"pob_xml_path": "fake.xml"}} if sid == "s1" else None,
    )
    monkeypatch.setattr(main_mod, "read_build_xml", lambda _p: "<xml/>")
    disabled_resp = {
        "ok": False,
        "error": "price_check_disabled",
        "message": "The live price check is turned off.",
    }
    with patch("app.main.rank_live_listings", new=AsyncMock(return_value=disabled_resp)):
        client = TestClient(main_mod.app)
        resp = client.post(
            "/api/trade/rank-listings",
            json={
                "session_id": "s1",
                "slot": "Weapon 2",
                "focus": "offense",
                "max_price": 5,
                "currency": "divine",
            },
        )
    assert resp.status_code == 200
    assert resp.json()["ok"] is False
    assert resp.json()["error"] == "price_check_disabled"
