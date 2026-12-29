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
                {"id": "explicit.stat_proj", "text": "+2 to Level of all Projectile Skills", "gain": 12},
                {"id": "explicit.stat_bow", "text": "increased Damage with Bow Skills", "gain": 8},
                {"id": "explicit.stat_life", "text": "to maximum Life", "gain": 6},
                {"id": "explicit.stat_fire", "text": "to Fire Resistance", "gain": 5},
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
    captured_specs: list[dict] = []

    async def fake_fetch_fn(spec, max_listings=8, **_kwargs):
        captured_specs.append(dict(spec))
        return fake_fetch

    with (
        patch("app.live_trade_ranker._weigh", return_value=(fake_filters, "")),
        patch("app.live_trade_ranker.fetch_trade_listings", new=fake_fetch_fn),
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

    # Verify login-free count query uses smart slot sort (no weighted_sum)
    assert captured_specs
    for spec in captured_specs:
        assert "weighted_sum" not in spec
        assert "stats" in spec and spec["stats"]
        assert "min_matches" in spec
        assert spec.get("sort") == {"price": "asc"}

    assert off["ok"] is True
    assert off["ranked"][0]["name"] == "Gale Fang"
    assert off["ranked"][0]["seller"] == "SellerOne"
    assert off["ranked"][0]["whisper"].startswith("@SellerOne")
    assert off["ranked"][0]["mods"]
    assert "+20.0% DPS" in off["ranked"][0]["why"]
    assert defn["ranked"][0]["name"] == "Iron Wall"
    assert bal["ranked"][0]["name"] == "Gale Fang"  # +20 + 2 = 22 > +3 + 15 = 18


def test_rank_live_listings_goal_context_keep_res_penalizes_res_loss():
    from app.live_trade_ranker import _parse_goal_context, _rank_key

    goal = _parse_goal_context("Max boss DPS, keep 75% fire res capped")
    assert goal["keep_res"] is True
    assert goal["prefer_offense"] is True

    loses_res = {"dps_pct": 12.0, "ehp_pct": 0.0, "changes": {"FireResist": -15}}
    keeps_res = {"dps_pct": 12.0, "ehp_pct": 2.0, "changes": {"FireResist": 5}}
    assert _rank_key(keeps_res, "offense", goal) > _rank_key(loses_res, "offense", goal)


def test_rank_listings_endpoint_passes_disabled_error(monkeypatch):
    monkeypatch.setattr(
        main_mod.session_store,
        "get_session",
        lambda sid: {"id": sid, "loaded_build": {"pob_xml_path": "fake.xml"}} if sid == "s1" else None,
    )
    def fake_read_xml(loaded_build):
        assert isinstance(loaded_build, dict), "read_build_xml expects the loaded_build dict"
        return "<xml/>"

    monkeypatch.setattr(main_mod, "read_build_xml", fake_read_xml)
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


def test_poe2_tool_trade_rank_cli_returns_seller_whisper_and_pob_deltas(capsys):
    import json
    import sys
    import scripts.poe2_tool as poe2_tool

    fake_result = {
        "ok": True,
        "slot": "Weapon 2",
        "focus": "offense",
        "ranked": [
            {
                "name": "Gale Fang",
                "base_type": "Toxic Quiver",
                "price": {"amount": 2, "currency": "divine", "text": "2 divine"},
                "seller": "SellerOne",
                "whisper": "@SellerOne Hi, I would like to buy your Gale Fang",
                "mods": ["+2 to Level of all Projectile Skills"],
                "dps_pct": 20.0,
                "ehp_pct": 2.0,
                "trade_url": "https://www.pathofexile.com/trade2/search/poe2/Test/abc123",
            }
        ],
    }

    with (
        patch.object(poe2_tool, "stored_build_xml", return_value="<xml/>"),
        patch.object(poe2_tool, "rank_live_listings", new=AsyncMock(return_value=fake_result)),
        patch.object(poe2_tool.pob_engine, "shutdown"),
        patch.object(
            sys,
            "argv",
            [
                "poe2_tool.py",
                "trade-rank",
                "--id",
                "build1",
                "--slot",
                "Weapon 2",
                "--max-price",
                "5",
                "--currency",
                "divine",
                "--focus",
                "offense",
            ],
        ),
    ):
        poe2_tool.main()

    out = json.loads(capsys.readouterr().out)
    assert out["ok"] is True
    top = out["ranked"][0]
    assert top["seller"] == "SellerOne"
    assert top["whisper"].startswith("@SellerOne")
    assert top["mods"] == ["+2 to Level of all Projectile Skills"]
    assert top["dps_pct"] == 20.0
    assert top["ehp_pct"] == 2.0
    assert "pathofexile.com/trade2" in top["trade_url"]


def test_listing_to_pob_text_parses_poe2_dict_mods_and_strips_markup():
    raw = {
        "id": "poe2-dict",
        "listing": {"price": {"amount": 3, "currency": "divine"}, "account": {"name": "BowGuy"}},
        "item": {
            "name": "Carrion Twine",
            "baseType": "Tribal Bow",
            "rarity": "RARE",
            "identified": True,
            "implicitMods": [
                {"description": "Targets can be affected by +1 of your [Poison|Poisons] at the same time"}
            ],
            "explicitMods": [
                {"description": "Adds 14 to 23 [Physical|Physical] Damage"},
                {"description": "+71 to [Accuracy|Accuracy] Rating"},
                {"description": "Grants 3 Life per Enemy [Hit]"},
            ],
            "desecratedMods": [
                {"description": "+3 to Level of all [Projectile|Projectile] Skills"}
            ],
        },
    }
    text = listing_to_pob_text(raw)
    assert "Targets can be affected by +1 of your Poisons at the same time" in text
    assert "Adds 14 to 23 Physical Damage" in text
    assert "+71 to Accuracy Rating" in text
    assert "Grants 3 Life per Enemy Hit" in text
    assert "+3 to Level of all Projectile Skills" in text
    assert "[Physical|" not in text
    assert "[Hit]" not in text


def test_extract_quality_handles_poe2_bracket_markup_and_single_seller_url():
    import json
    from urllib.parse import parse_qs, urlparse
    from app.live_trade_ranker import extract_listing_summary

    raw = {
        "id": "listing-q",
        "listing": {
            "price": {"amount": 85, "currency": "divine"},
            "account": {"name": "Tena#9670", "lastCharacterName": "TenaChar"},
        },
        "item": {
            "name": "Skull Volley",
            "baseType": "Heavy Bow",
            "rarity": "RARE",
            "properties": [{"name": "[Quality]", "values": [["+20%", 1]]}],
            "explicitMods": [{"description": "163% increased [Physical] Damage"}],
        },
    }
    pob_text = listing_to_pob_text(raw)
    assert "Quality: +20%" in pob_text

    summary = extract_listing_summary(raw, query_id="qid", league="Conquerors of Wraeclast")
    url = summary["trade_url"]
    assert url is not None and "?q=" in url
    payload = json.loads(parse_qs(urlparse(url).query)["q"][0])
    assert payload["query"]["type"] == "Heavy Bow"
    assert payload["query"]["filters"]["trade_filters"]["filters"]["account"]["input"] == "Tena#9670"
    assert payload["query"]["filters"]["trade_filters"]["filters"]["price"] == {
        "min": 85,
        "max": 85,
        "option": "divine",
    }


def test_slot_craft_rules_exact_poe2_matrix():
    from app.live_trade_ranker import slot_craft_rules

    bow = slot_craft_rules("Weapon 1", base_type="Warmonger Bow")
    assert bow["can_quality"] is True and bow["quality_currency"] == "Blacksmith's Whetstone"
    assert bow["max_craft_sockets"] == 2 and bow["can_runes"] is True and bow["locked"] is False

    body = slot_craft_rules("Body Armour", base_type="Sleek Jacket")
    assert body["can_quality"] is True and body["quality_currency"] == "Armourer's Scrap"
    assert body["max_craft_sockets"] == 2 and body["can_runes"] is True

    helm = slot_craft_rules("Helmet", base_type="Ancestral Tiara")
    assert helm["can_quality"] is True and helm["max_craft_sockets"] == 1 and helm["can_runes"] is True

    amulet = slot_craft_rules("Amulet", base_type="Solar Amulet")
    assert amulet["can_quality"] is False and amulet["max_craft_sockets"] == 0 and amulet["can_runes"] is False
    assert amulet["can_catalyst"] is True and amulet["can_anoint"] is True

    ring = slot_craft_rules("Ring 2", base_type="Ruby Ring")
    assert ring["can_quality"] is False and ring["max_craft_sockets"] == 0 and ring["can_runes"] is False
    assert ring["can_catalyst"] is True and ring["can_anoint"] is False

    quiver = slot_craft_rules("Weapon 2", base_type="Toxic Quiver")
    assert quiver["can_quality"] is False and quiver["max_craft_sockets"] == 0 and quiver["can_runes"] is False

    belt = slot_craft_rules("Belt", base_type="Heavy Belt")
    assert belt["can_quality"] is False and belt["max_craft_sockets"] == 0 and belt["can_runes"] is False

    corrupted_bow = slot_craft_rules("Weapon 1", base_type="Warmonger Bow", corrupted=True)
    assert corrupted_bow["locked"] is True and corrupted_bow["lock_reason"] == "Corrupted"
    assert corrupted_bow["can_quality"] is False and corrupted_bow["max_craft_sockets"] == 0 and corrupted_bow["can_runes"] is False

    mirrored_ring = slot_craft_rules("Ring 1", base_type="Breach Ring", mirrored=True)
    assert mirrored_ring["locked"] is True and mirrored_ring["lock_reason"] == "Mirrored"


def test_virtual_optimizations_and_staged_items_and_required_stats():
    from app.live_trade_ranker import _apply_virtual_optimizations, apply_staged_items, slot_craft_rules

    bow_entry = {
        "id": "b1",
        "item": {
            "name": "Bramble Rain",
            "baseType": "Warmonger Bow",
            "rarity": "RARE",
            "properties": [{"name": "[Quality]", "values": [["+12%", 1]]}],
            "sockets": [{"group": 0}],
            "explicitMods": [{"description": "208% increased [Physical] Damage"}],
        },
    }
    raw_eval = {"verdict": "better", "dps_pct": 10.0, "ehp_pct": 0.0, "changes": {}}
    engine = MagicMock()
    engine.compare_item = MagicMock(return_value={"base": {"CombinedDPS": 1000, "TotalEHP": 10000}, "slots": [{"slot": "Weapon 1", "dps": 1200, "ehp": 10000}]})

    with patch("app.live_trade_ranker._cached_rune_price_div", return_value=0.1), patch(
        "app.live_trade_ranker._slot_row",
        return_value={"verdict": "better", "dps_pct": 25.0, "ehp_pct": 0.0, "changes": {}},
    ):
        bow_rules = slot_craft_rules("Weapon 1", base_type="Warmonger Bow")
        final_eval, final_text, edits = _apply_virtual_optimizations(
            "<xml/>", bow_entry, raw_eval, "Weapon 1", "offense", bow_rules, None, engine
        )
        assert final_eval["dps_pct"] == 25.0
        assert edits["quality_from"] == 12 and edits["quality_to"] == 20
        assert edits["sockets_from"] == 1 and edits["sockets_to"] == 2
        assert len(edits["runes_added"]) == 2
        assert "Quality: +20%" in final_text
        assert "Sockets: S S" in final_text

        # Corrupted bow stays untouched
        corrupt_rules = slot_craft_rules("Weapon 1", base_type="Warmonger Bow", corrupted=True)
        c_eval, _c_text, c_edits = _apply_virtual_optimizations(
            "<xml/>", bow_entry, raw_eval, "Weapon 1", "offense", corrupt_rules, None, engine
        )
        assert c_eval["dps_pct"] == 10.0
        assert c_edits["applied_labels"] == []

        # Ring stays untouched (no generic quality, sockets, or runes)
        ring_rules = slot_craft_rules("Ring 2", base_type="Ruby Ring")
        r_eval, _r_text, r_edits = _apply_virtual_optimizations(
            "<xml/>", bow_entry, raw_eval, "Ring 2", "offense", ring_rules, None, engine
        )
        assert r_eval["dps_pct"] == 10.0
        assert r_edits["applied_labels"] == []

    # Test apply_staged_items skips exclude_slot
    equip_calls = []

    def fake_equip(xml, text, slot):
        equip_calls.append(slot)
        return {"ok": True, "xml": xml + f"<{slot}/>", "stats": {"CombinedDPS": 1500}}

    engine.equip_item = fake_equip
    new_xml, stats = apply_staged_items(
        "<xml/>",
        [
            {"slot": "Weapon 1", "pob_text": "Rarity: RARE\nBow"},
            {"slot": "Ring 2", "pob_text": "Rarity: RARE\nRing"},
        ],
        engine,
        exclude_slot="Ring 2",
    )
    assert equip_calls == ["Weapon 1"]
    assert "<Weapon 1/>" in new_xml and stats == {"CombinedDPS": 1500}


def test_evaluate_virtual_loadout_includes_hp_es_evasion_and_deflection_deltas():
    import xml.etree.ElementTree as ET
    from app.live_trade_ranker import evaluate_virtual_loadout
    from app.pob_parser import _parse_pob_player_stats

    engine = MagicMock()
    engine.audit_items = MagicMock(
        return_value={
            "base": {
                "CombinedDPS": 10000,
                "TotalEHP": 17000,
                "Life": 1600,
                "EnergyShield": 450,
                "Evasion": 5062,
                "EvadeChance": 36,
                "DeflectionRating": 1265.5,
                "DeflectChance": 10,
                "FireResist": 75,
                "ColdResist": 75,
                "LightningResist": 75,
                "ChaosResist": 75,
                "Str": 60,
                "Dex": 170,
                "Int": 90,
                "ReqStr": 56,
                "ReqDex": 163,
                "ReqInt": 83,
            }
        }
    )
    engine.equip_item = MagicMock(
        return_value={
            "ok": True,
            "xml": "<xml/>",
            "stats": {
                "CombinedDPS": 12000,
                "TotalEHP": 18500,
                "Life": 1750,
                "EnergyShield": 0,  # explicit 0 must NOT fall back to before (450)
                "Evasion": 6100,
                "EvadeChance": 42,
                "DeflectionRating": 1800,
                "DeflectChance": 14,
                "FireResist": 75,
                "ColdResist": 75,
                "LightningResist": 75,
                "ChaosResist": 75,
                "Str": 63,
                "Dex": 173,
                "Int": 92,
                "ReqStr": 56,
                "ReqDex": 163,
                "ReqInt": 83,
            },
        }
    )

    out = evaluate_virtual_loadout(
        "<xml/>",
        [{"slot": "Body Armour", "pob_text": "Rarity: RARE\nVest"}],
        engine,
    )
    assert out["ok"] is True
    assert out["defences"] == {
        "life": {"before": 1600, "after": 1750, "delta": 150},
        "energy_shield": {"before": 450, "after": 0, "delta": -450},
        "evasion": {"before": 5062, "after": 6100, "delta": 1038},
        "evade_chance": {"before": 36, "after": 42, "delta": 6},
        "deflection_rating": {"before": 1266, "after": 1800, "delta": 534},
        "deflect_chance": {"before": 10, "after": 14, "delta": 4},
    }

    build_el = ET.fromstring(
        """
        <Build>
          <PlayerStat stat="Evasion" value="5062"/>
          <PlayerStat stat="EvadeChance" value="36"/>
          <PlayerStat stat="DeflectionRating" value="1265.5"/>
          <PlayerStat stat="DeflectChance" value="10"/>
        </Build>
        """
    )
    parsed = _parse_pob_player_stats(build_el)
    assert parsed["defence"]["evasion"] == 5062
    assert parsed["defence"]["evade_chance"] == 36
    assert parsed["defence"]["deflection_rating"] == 1265.5
    assert parsed["defence"]["deflect_chance"] == 10


def test_parse_goal_context_defence_and_maintain_poison_dots():
    from app.live_trade_ranker import _parse_goal_context, _rank_key

    goal = _parse_goal_context(
        "Can you check what the top poisonburst arrow monk players are doing build wise ? "
        "it looks like they have more evasion and flection than me, like much more while "
        "maintaining high poison dots damage. how could i achieve that for around 60divs ?"
    )
    assert goal["prefer_defence"] is True
    assert goal["prefer_offense"] is False
    assert goal["keep_dps"] is True
    assert goal["wants_evasion"] is True
    assert goal["wants_deflection"] is True

    goal_extra = _parse_goal_context("Need +30 spirit, faster movement speed, and more ES while keeping DPS")
    assert goal_extra["wants_spirit"] is True
    assert goal_extra["wants_speed"] is True
    assert goal_extra["wants_es"] is True
    assert goal_extra["keep_dps"] is True

    # A bow/chest losing -20% DPS must rank below one preserving DPS when keep_dps=True
    big_ehp_lose_dps = {"dps_pct": -20.0, "ehp_pct": 25.0, "changes": {"evasion": 1000, "deflect_chance": 5}}
    keep_dps_gain_ehp = {"dps_pct": -1.0, "ehp_pct": 12.0, "changes": {"evasion": 1200, "deflect_chance": 6}}
    assert _rank_key(keep_dps_gain_ehp, "balanced", goal) > _rank_key(big_ehp_lose_dps, "balanced", goal)


def test_special_rune_carryover_and_no_downgrade_of_listed_runes():
    from app.live_trade_ranker import _apply_virtual_optimizations, _current_slot_special_runes, slot_craft_rules

    xml = """<PathOfBuilding2><Items activeItemSet="1"><ItemSet id="1"><Slot name="Body Armour" itemId="1"/></ItemSet>
    <Item id="1">Rarity: RARE
Gloom Keep
Sleek Jacket
Sockets: S S
Implicits: 0
{rune}50% reduced effect of Curses on you
{rune}+12% to Fire Resistance
+100 to maximum Life
</Item></Items></PathOfBuilding2>"""
    carried = _current_slot_special_runes(xml, "Body Armour")
    assert carried == ["50% reduced effect of Curses on you"]

    # Listing already has strong rune mods; virtual overwrite returning worse score must be discarded
    entry = {
        "id": "b-rune",
        "item": {
            "name": "Strong Chest",
            "baseType": "Hardleather Coat",
            "rarity": "RARE",
            "sockets": [{"group": 0}, {"group": 1}],
            "explicitMods": [{"description": "+100 to maximum Life"}],
            "runeMods": [{"description": "50% reduced effect of Curses on you"}],
        },
    }
    raw_eval = {"verdict": "better", "dps_pct": 0.0, "ehp_pct": 18.0, "changes": {}}
    engine = MagicMock()
    def fake_eval(_xml, _slot, _entry, _engine, pob_text_override=None):
        if pob_text_override and "50% reduced effect of Curses on you" in pob_text_override:
            return {"verdict": "better", "dps_pct": 0.0, "ehp_pct": 18.0, "changes": {}}
        return {"verdict": "worse", "dps_pct": 0.0, "ehp_pct": 5.0, "changes": {}}

    with patch("app.live_trade_ranker._cached_rune_price_div", return_value=0.05), patch(
        "app.live_trade_ranker.evaluate_listing_in_pob",
        side_effect=fake_eval,
    ):
        final_eval, pob_text, edits = _apply_virtual_optimizations(
            xml,
            entry,
            raw_eval,
            "Body Armour",
            "defence",
            slot_craft_rules("Body Armour", base_type="Hardleather Coat"),
            None,
            engine,
            carry_runes=[],
        )
    assert final_eval["ehp_pct"] == 18.0
    assert edits["runes_added"] == []
    assert "50% reduced effect of Curses on you" in pob_text


def test_compare_plan_store_and_one_shot_take():
    from app.live_trade_ranker import store_compare_plan, take_compare_plan

    stored = store_compare_plan(
        "sess-cp-1",
        {
            "title": "60div Evasion & Deflection",
            "goal_context": "more evasion and deflection while maintaining poison DPS",
            "total_budget": 60,
            "currency": "divine",
            "focus": "defence",
            "slots": [
                {
                    "slot": "Body Armour",
                    "budget": 20,
                    "base_type": "Hardleather Coat",
                    "min_evasion": 2000,
                    "required_stats": ["Gain Deflection Rating equal to #% of Evasion Rating"],
                    "note": "Keep Craiceann rune",
                },
                {"slot": "NotARealSlot", "budget": 5},
            ],
        },
    )
    assert len(stored["slots"]) == 1
    assert stored["slots"][0]["paperdoll_slot"] == "body"
    assert stored["slots"][0]["min_evasion"] == 2000
    assert take_compare_plan("sess-cp-1") == stored
    assert take_compare_plan("sess-cp-1") is None


def test_rank_live_listings_skips_generic_upgrade_spec_with_ai_filters():
    from app.live_trade_ranker import rank_live_listings

    captured_specs: list[dict] = []

    async def fake_fetch(spec, max_listings=20, max_wait_s=15.0):
        captured_specs.append(dict(spec))
        return {"ok": True, "listings": [], "query_id": "q1", "league": "Conquerors of Wraeclast", "total": 0}

    with patch("app.live_trade_ranker._upgrade_trade_spec") as mock_upg, patch(
        "app.live_trade_ranker._weigh",
        return_value=({"category": "armour.chest", "weighted_sum": {"mods": [{"id": "explicit.ev", "text": "+100 to Evasion Rating"}]}}, None),
    ), patch("app.live_trade_ranker.fetch_trade_listings", side_effect=fake_fetch):
        res = asyncio.run(
            rank_live_listings(
                "<xml/>",
                "Body Armour",
                "defence",
                20,
                "divine",
                MagicMock(),
                base_type="Hardleather Coat",
                min_evasion=2000,
                required_stats=["Gain Deflection Rating equal to #% of Evasion Rating"],
            )
        )
    mock_upg.assert_not_called()
    assert res["ok"] is True
    assert captured_specs[0]["base_type"] == "Hardleather Coat"
    assert captured_specs[0]["min_evasion"] == 2000
    assert captured_specs[0]["required_stats"] == ["Gain Deflection Rating equal to #% of Evasion Rating"]
