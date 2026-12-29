from __future__ import annotations

import asyncio
import json
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

import pytest
from fastapi.testclient import TestClient

from app import poe_ninja
from app.main import app


SAMPLE_INDEX_STATE = {
    "economyLeagues": [
        {
            "name": "Conquerors of Wraeclast",
            "url": "conquerorsofwraeclast",
            "displayName": "Conquerors of Wraeclast",
            "hardcore": False,
            "indexed": True,
            "isPrivate": False,
        },
        {
            "name": "HC Conquerors of Wraeclast",
            "url": "conquerorsofwraeclasthc",
            "displayName": "HC Conquerors of Wraeclast",
            "hardcore": True,
            "indexed": False,
            "isPrivate": False,
        },
    ]
}

SAMPLE_CURRENCY_OVERVIEW = {
    "core": {
        "rates": {"exalted": 350.0, "chaos": 20.0},
        "primary": "divine",
        "secondary": "chaos",
    },
    "items": [
        {"id": "divine", "name": "Divine Orb", "category": "Currency", "detailsId": "divine-orb"},
        {"id": "exalted", "name": "Exalted Orb", "category": "Currency", "detailsId": "exalted-orb"},
        {"id": "chaos", "name": "Chaos Orb", "category": "Currency", "detailsId": "chaos-orb"},
        {"id": "annul", "name": "Orb of Annulment", "category": "Currency", "detailsId": "orb-of-annulment"},
    ],
    "lines": [
        {
            "id": "divine",
            "primaryValue": 1.0,
            "volumePrimaryValue": 500000,
            "sparkline": {"totalChange": -5.0},
        },
        {
            "id": "chaos",
            "primaryValue": 0.05,
            "volumePrimaryValue": 300000,
            "sparkline": {"totalChange": 10.5},
        },
        {
            "id": "exalted",
            "primaryValue": 0.002857,
            "volumePrimaryValue": 20000,
            "sparkline": {"totalChange": -2.0},
        },
        {
            "id": "annul",
            "primaryValue": 0.1,
            "volumePrimaryValue": 1200,
            "sparkline": {"totalChange": 3.25},
        },
    ],
}


def test_normalize_overview_computes_rates():
    result = poe_ninja.normalize_overview(
        SAMPLE_CURRENCY_OVERVIEW,
        league_name="Conquerors of Wraeclast",
        league_slug="conquerorsofwraeclast",
        overview_type="Currency",
    )
    assert result["ok"] is True
    assert result["source"] == "poe.ninja"
    assert result["source_url"] == "https://poe.ninja/poe2/economy/conquerorsofwraeclast/currency"
    assert result["core_rates"] == {
        "divine_to_exalted": 350.0,
        "divine_to_chaos": 20.0,
        "chaos_to_exalted": 17.5,
    }
    by_id = {it["id"]: it for it in result["items"]}
    assert by_id["chaos"]["exalted_value"] == 17.5
    assert by_id["chaos"]["chaos_value"] == 1.0
    assert by_id["annul"]["exalted_value"] == 35.0
    assert by_id["annul"]["chaos_value"] == 2.0
    assert by_id["annul"]["change_7d_pct"] == 3.25
    # Sorted by volume_divine descending
    assert result["items"][0]["id"] == "divine"


def test_format_currency_rates_block_includes_key_details():
    normalized = poe_ninja.normalize_overview(
        SAMPLE_CURRENCY_OVERVIEW,
        league_name="Conquerors of Wraeclast",
        league_slug="conquerorsofwraeclast",
        overview_type="Currency",
    )
    block = poe_ninja.format_currency_rates_block(normalized)
    assert "### LIVE POE.NINJA CURRENCY RATES (PoE 2)" in block
    assert "Conquerors of Wraeclast" in block
    assert "https://poe.ninja/poe2/economy/conquerorsofwraeclast/currency" in block
    assert "1 Divine Orb = 350 Exalted Orbs = 20.0 Chaos Orbs" in block
    assert "1 Chaos Orb = 17.5 Exalted Orbs" in block
    assert "Orb of Annulment: 35.0 Exalted" in block


@pytest.mark.parametrize(
    "text,expected",
    [
        ("What is the cheapest way to craft a bow?", True),
        ("How many exalted orbs is a divine right now?", True),
        ("Is this profitable to flip with omens?", True),
        ("Check poe.ninja prices for essences", True),
        ("Which support gem gives more DPS?", False),
        ("How do I path to Acrimony on the passive tree?", False),
        ("", False),
    ],
)
def test_needs_currency_context(text: str, expected: bool):
    assert poe_ninja.needs_currency_context(text) is expected


def test_fetch_poe_ninja_overview_and_disk_fallback(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    cache_file = tmp_path / "poe_ninja_cache.json"
    monkeypatch.setattr(poe_ninja, "DISK_CACHE_PATH", cache_file)
    monkeypatch.setattr(poe_ninja, "_overview_cache", {})
    monkeypatch.setattr(poe_ninja, "_index_cache", None)

    def make_resp(data):
        resp = MagicMock()
        resp.raise_for_status = MagicMock()
        resp.json = MagicMock(return_value=data)
        return resp

    mock_client = AsyncMock()
    mock_client.get = AsyncMock(
        side_effect=[make_resp(SAMPLE_INDEX_STATE), make_resp(SAMPLE_CURRENCY_OVERVIEW)]
    )
    mock_cm = AsyncMock()
    mock_cm.__aenter__.return_value = mock_client
    mock_cm.__aexit__.return_value = False

    with patch("app.poe_ninja.httpx.AsyncClient", return_value=mock_cm):
        live = asyncio.run(poe_ninja.fetch_poe_ninja_overview("Currency", query="annul"))
    assert live["ok"] is True
    assert live["league"] == "Conquerors of Wraeclast"
    assert [it["id"] for it in live["items"]] == ["annul"]
    assert cache_file.exists()
    persisted = json.loads(cache_file.read_text(encoding="utf-8"))
    assert "conquerorsofwraeclast::currency" in persisted

    # Now clear memory cache and simulate network outage -> stale disk fallback
    monkeypatch.setattr(poe_ninja, "_overview_cache", {})
    monkeypatch.setattr(poe_ninja, "_index_cache", None)
    failing_client = AsyncMock()
    failing_client.get = AsyncMock(side_effect=RuntimeError("offline"))
    failing_cm = AsyncMock()
    failing_cm.__aenter__.return_value = failing_client
    failing_cm.__aexit__.return_value = False

    with patch("app.poe_ninja.httpx.AsyncClient", return_value=failing_cm):
        fallback = asyncio.run(poe_ninja.fetch_poe_ninja_overview("Currency", force=True))
    assert fallback["ok"] is True
    assert fallback.get("stale") is True
    assert fallback["core_rates"]["divine_to_exalted"] == 350.0


def test_economy_currency_endpoint():
    fake = poe_ninja.normalize_overview(
        SAMPLE_CURRENCY_OVERVIEW,
        league_name="Conquerors of Wraeclast",
        league_slug="conquerorsofwraeclast",
        overview_type="Currency",
    )
    with patch("app.main.fetch_poe_ninja_overview", new=AsyncMock(return_value=fake)) as mock_fetch:
        client = TestClient(app)
        resp = client.get("/api/economy/currency?type=Currency&query=chaos&limit=5")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["league_slug"] == "conquerorsofwraeclast"
    mock_fetch.assert_awaited_once_with(
        overview_type="Currency",
        league=None,
        query="chaos",
        limit=5,
        force=False,
    )


SAMPLE_UNIQUE_WEAPONS_STASH = {
    "core": {"rates": {"exalted": 350.0, "chaos": 20.0}},
    "lines": [
        {
            "id": 730,
            "detailsId": "runeseekers-call-runic-fork",
            "name": "Runeseeker's Call",
            "baseType": "Runic Fork",
            "icon": "https://web.poecdn.com/gen/image/runic.png",
            "category": "[Wand]",
            "primaryValue": 350.0,
            "listingCount": 52,
            "corrupted": False,
            "sparkLine": {"totalChange": 1.45},
        },
        {
            "id": 755,
            "detailsId": "overseer-tablet-normal",
            "name": "Overseer Tablet",
            "baseType": "Overseer Tablet",
            "variant": "Normal",
            "icon": "https://web.poecdn.com/gen/image/tablet.png",
            "category": "Tablet",
            "primaryValue": 1.0,
            "listingCount": 7,
            "corrupted": True,
            "sparkLine": {"totalChange": -10.0},
        },
    ],
}


def test_normalize_stash_overview():
    result = poe_ninja.normalize_overview(
        SAMPLE_UNIQUE_WEAPONS_STASH,
        league_name="Conquerors of Wraeclast",
        league_slug="conquerorsofwraeclast",
        overview_type="UniqueWeapons",
    )
    assert result["ok"] is True
    assert result["group"] == "equipment"
    assert result["source_url"] == "https://poe.ninja/poe2/economy/conquerorsofwraeclast/unique-weapons"
    assert len(result["items"]) == 2
    first = result["items"][0]
    assert first["id"] == "runeseekers-call-runic-fork"
    assert first["base_type"] == "Runic Fork"
    assert first["category"] == "Wand"
    assert first["listing_count"] == 52
    assert first["divine_value"] == 350.0
    assert first["exalted_value"] == 122500.0
    assert first["change_7d_pct"] == 1.45
    assert result["items"][1]["corrupted"] is True
    assert result["items"][1]["variant"] == "Normal"


def test_category_aliases():
    assert poe_ninja._canonical_type("Omens") == "Ritual"
    assert poe_ninja._canonical_type("Abyssal Bones") == "Abyss"
    assert poe_ninja._canonical_type("Unique Relics") == "UniqueSanctumRelics"
    assert poe_ninja._canonical_type("PrecursorTablets") == "PrecursorTablets"
    assert len(poe_ninja.CATEGORY_SPECS) == 24


def test_search_poe_ninja_all_selects_matching_categories(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(poe_ninja, "_search_index_cache", {})
    monkeypatch.setattr(poe_ninja, "_index_cache", (9999999999.0, SAMPLE_INDEX_STATE["economyLeagues"]))

    fake_search_index = {
        "Currency": [{"name": "Divine Orb"}],
        "PrecursorTablets": [{"name": "Overseer Tablet"}],
        "UniqueWeapons": [{"name": "Runeseeker's Call"}],
    }
    mock_resp = MagicMock()
    mock_resp.raise_for_status = MagicMock()
    mock_resp.json = MagicMock(return_value={"items": fake_search_index})
    mock_client = AsyncMock()
    mock_client.get = AsyncMock(return_value=mock_resp)
    mock_cm = AsyncMock()
    mock_cm.__aenter__.return_value = mock_client
    mock_cm.__aexit__.return_value = False

    fetched_cats: list[str] = []

    async def fake_fetch(overview_type="Currency", league=None, query=None, limit=None, force=False):
        fetched_cats.append(overview_type)
        if overview_type == "PrecursorTablets":
            ov = poe_ninja.normalize_overview(
                SAMPLE_UNIQUE_WEAPONS_STASH,
                league_name="Conquerors of Wraeclast",
                league_slug="conquerorsofwraeclast",
                overview_type="PrecursorTablets",
            )
            return poe_ninja._apply_filter_and_limit(ov, query=query)
        return poe_ninja.normalize_overview(
            SAMPLE_CURRENCY_OVERVIEW,
            league_name="Conquerors of Wraeclast",
            league_slug="conquerorsofwraeclast",
            overview_type=overview_type,
        )

    with (
        patch("app.poe_ninja.httpx.AsyncClient", return_value=mock_cm),
        patch("app.poe_ninja.fetch_poe_ninja_overview", new=fake_fetch),
    ):
        res = asyncio.run(poe_ninja.search_poe_ninja_all("overseer"))

    assert res["ok"] is True
    assert fetched_cats == ["PrecursorTablets"]
    assert res["matched_categories"] == ["PrecursorTablets"]
    assert res["total_matches"] == 1
    assert res["items"][0]["name"] == "Overseer Tablet"


def test_economy_search_endpoint():
    fake = {
        "ok": True,
        "source": "poe.ninja",
        "league": "Conquerors of Wraeclast",
        "query": "overseer",
        "matched_categories": ["PrecursorTablets"],
        "total_matches": 1,
        "items": [{"id": "overseer-tablet", "name": "Overseer Tablet"}],
    }
    with patch("app.main.search_poe_ninja_all", new=AsyncMock(return_value=fake)) as mock_search:
        client = TestClient(app)
        resp = client.get("/api/economy/search?q=overseer&limit=20")
    assert resp.status_code == 200
    assert resp.json()["total_matches"] == 1
    mock_search.assert_awaited_once_with(query="overseer", league=None, limit=20, force=False)


def test_search_poe_ninja_all_warm_fast_path_skips_http_client(monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setattr(poe_ninja, "_index_cache", (9999999999.0, SAMPLE_INDEX_STATE["economyLeagues"]))
    monkeypatch.setattr(poe_ninja, "_search_index_cache", {})
    monkeypatch.setattr(poe_ninja, "_search_index_lower_cache", {})
    monkeypatch.setattr(poe_ninja, "_search_results_cache", {})
    monkeypatch.setattr(poe_ninja, "_overview_cache", {})

    poe_ninja._store_search_index(
        "conquerorsofwraeclast",
        {"Currency": [{"name": "Divine Orb"}, {"name": "Chaos Orb"}]},
        9999999999.0,
    )
    overview = poe_ninja.normalize_overview(
        SAMPLE_CURRENCY_OVERVIEW,
        league_name="Conquerors of Wraeclast",
        league_slug="conquerorsofwraeclast",
        overview_type="Currency",
    )
    poe_ninja._overview_cache[("conquerorsofwraeclast", "currency")] = (9999999999.0, overview)

    with patch("app.poe_ninja.httpx.AsyncClient", side_effect=AssertionError("must not open HTTP client")):
        first = asyncio.run(poe_ninja.search_poe_ninja_all("divine"))
        second = asyncio.run(poe_ninja.search_poe_ninja_all("divine"))

    assert first["ok"] is True
    assert first["total_matches"] == 1
    assert first["items"][0]["name"] == "Divine Orb"
    assert second == first

