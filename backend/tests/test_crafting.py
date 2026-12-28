"""Tests for offline PoE2 crafting engine and /api/craft/* endpoints."""

from __future__ import annotations

import math
import random
from pathlib import Path
from unittest.mock import patch

import pytest
from fastapi.testclient import TestClient

from app import crafting
from app.pob_engine import find_pob2_install

SYNTHETIC_BOW_LUA = r"""
return function(itemBases)
itemBases["Metadata/Items/Weapons/TwoHandWeapons/Bows/FourBow6"] = {
	name = "Dualstring Bow",
	type = "Bow",
	quality = 20,
	socketLimit = 4,
	tags = { bow = true, default = true, ranged = true, two_hand_weapon = true, twohand = true, weapon = true, },
	implicit = "Bow Attacks fire an additional Arrow",
	implicitModTypes = { { "attack" }, },
	weapon = { PhysicalMin = 30, PhysicalMax = 55, CritChanceBase = 5, AttackRateBase = 1.2, Range = 120, },
	req = { level = 28, dex = 60, },
}
end
"""

SYNTHETIC_MOD_ITEM_LUA = r"""
return {
	["LocalAddedPhys1"] = { type = "Prefix", affix = "Glinting", "Adds (1-3) to (4-6) Physical Damage", level = 1, group = "LocalAddedPhysicalDamage", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "physical_damage", "damage", "physical", "attack" }, tradeHashes = { [1] = { "Adds (1-3) to (4-6) Physical Damage" }, } },
	["LocalAddedPhys2"] = { type = "Prefix", affix = "Tempered", "Adds (10-14) to (20-26) Physical Damage", level = 60, group = "LocalAddedPhysicalDamage", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "physical_damage", "damage", "physical", "attack" }, tradeHashes = { [1] = { "Adds (10-14) to (20-26) Physical Damage" }, } },
	["LocalAddedPhys3"] = { type = "Prefix", affix = "Flaring", "Adds (20-30) to (40-50) Physical Damage", level = 75, group = "LocalAddedPhysicalDamage", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "physical_damage", "damage", "physical", "attack" }, tradeHashes = { [1] = { "Adds (20-30) to (40-50) Physical Damage" }, } },
	["LocalPhysPct1"] = { type = "Prefix", affix = "Merciless", "(120-169)% increased Physical Damage", level = 70, group = "LocalPhysicalDamagePercent", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "physical_damage", "damage", "physical", "attack" }, tradeHashes = { [2] = { "(120-169)% increased Physical Damage" }, } },
	["LocalAddedFire1"] = { type = "Prefix", affix = "Heated", "Adds (5-9) to (12-18) Fire Damage", level = 10, group = "LocalAddedFireDamage", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "elemental_damage", "damage", "elemental", "fire", "attack" }, tradeHashes = { [3] = { "Adds (5-9) to (12-18) Fire Damage" }, } },
	["LocalAttackSpeed1"] = { type = "Suffix", affix = "of Skill", "(10-15)% increased Attack Speed", level = 20, group = "LocalIncreasedAttackSpeed", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "speed", "attack" }, tradeHashes = { [4] = { "(10-15)% increased Attack Speed" }, } },
	["LocalCrit1"] = { type = "Suffix", affix = "of Precision", "+(1.0-2.0)% to Critical Hit Chance", level = 55, group = "LocalCriticalChance", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "critical", "attack" }, tradeHashes = { [5] = { "+(1.0-2.0)% to Critical Hit Chance" }, } },
	["Dex1"] = { type = "Suffix", affix = "of the Mongoose", "+(5-8) to Dexterity", level = 1, group = "Dexterity", weightKey = { "bow", "default", }, weightVal = { 1, 0 }, modTags = { "attribute" }, tradeHashes = { [6] = { "+(5-8) to Dexterity" }, } },
	["RingOnlyMod1"] = { type = "Suffix", affix = "of the Seal", "+(6-10)% to Cold Resistance", level = 1, group = "ColdResistance", weightKey = { "ring", "default", }, weightVal = { 1, 0 }, modTags = { "cold", "resistance" }, tradeHashes = { [7] = { "+(6-10)% to Cold Resistance" }, } },
	["BlockedByFirstMatch"] = { type = "Prefix", affix = "Nope", "Blocked Mod", level = 1, group = "Blocked", weightKey = { "bow", "default", }, weightVal = { 0, 1 }, modTags = { "damage" }, tradeHashes = {} },
}
"""

SYNTHETIC_MOD_EXCL_LUA = r"""
return {
	["EssencePhysBow"] = { type = "Prefix", affix = "of Essence", "Gain (20-25)% of Damage as Extra Physical Damage", level = 72, group = "EssenceExtraPhys", weightKey = { }, weightVal = { }, modTags = { "physical_damage", "physical" }, tradeHashes = {} },
}
"""

SYNTHETIC_ESSENCE_LUA = r"""
return {
	["Metadata/Items/Currency/CurrencyEssencePhysical"] = { name = "Essence of Abrasion", type = "Physical", tierLevel = 40, mods = { ["Bow"] = "LocalAddedPhys2", }, },
	["Metadata/Items/Currency/CurrencyPerfectEssencePhysical"] = { name = "Perfect Essence of Abrasion", type = "Physical", tierLevel = 72, mods = { ["Bow"] = "EssencePhysBow", }, },
}
"""


@pytest.fixture
def synth_data(tmp_path: Path) -> dict:
    data_dir = tmp_path / "Data"
    bases_dir = data_dir / "Bases"
    bases_dir.mkdir(parents=True)
    (bases_dir / "bow.lua").write_text(SYNTHETIC_BOW_LUA, encoding="utf-8")
    (data_dir / "ModItem.lua").write_text(SYNTHETIC_MOD_ITEM_LUA, encoding="utf-8")
    (data_dir / "ModItemExclusive.lua").write_text(SYNTHETIC_MOD_EXCL_LUA, encoding="utf-8")
    (data_dir / "Essence.lua").write_text(SYNTHETIC_ESSENCE_LUA, encoding="utf-8")
    return crafting.load_crafting_data_from_dir(data_dir)


def test_parse_and_mod_pool_eligibility(synth_data):
    pool_high = crafting.get_mod_pool("Dualstring Bow", 82, data=synth_data)
    assert pool_high["available"] is True
    assert pool_high["base"]["name"] == "Dualstring Bow"
    prefix_groups = {g["group"]: g for g in pool_high["prefixes"]}
    suffix_groups = {g["group"]: g for g in pool_high["suffixes"]}

    # BlockedByFirstMatch has weight 0 for "bow" before default=1
    assert "Blocked" not in prefix_groups
    # RingOnlyMod1 has no "bow" tag
    assert "ColdResistance" not in suffix_groups

    # Tier ordering: T1 is highest level (75)
    phys_tiers = prefix_groups["LocalAddedPhysicalDamage"]["tiers"]
    assert [t["tier"] for t in phys_tiers] == [1, 2, 3]
    assert phys_tiers[0]["id"] == "LocalAddedPhys3"
    assert phys_tiers[0]["level"] == 75

    # Essences resolve from both ModItem and ModItemExclusive
    ess_names = {e["name"] for e in pool_high["essences"]}
    assert ess_names == {"Essence of Abrasion", "Perfect Essence of Abrasion"}

    # Lower iLvl filters out high-level tiers
    pool_low = crafting.get_mod_pool("Dualstring Bow", 65, data=synth_data)
    low_phys = {g["group"]: g for g in pool_low["prefixes"]}["LocalAddedPhysicalDamage"]["tiers"]
    assert [t["id"] for t in low_phys] == ["LocalAddedPhys2", "LocalAddedPhys1"]
    assert [t["tier"] for t in low_phys] == [1, 2]


def test_crafting_lifecycle_and_omens(synth_data):
    rng = random.Random(42)
    state = {"base_name": "Dualstring Bow", "ilvl": 82, "quality": 20, "rarity": "normal", "prefixes": [], "suffixes": [], "fractured_ids": [], "history": []}

    # Transmute -> Magic (1 mod)
    res = crafting.apply_craft_step(state, "transmute", rng=rng, data=synth_data)
    assert res["ok"] is True
    state = res["state"]
    assert state["rarity"] == "magic"
    assert len(state["prefixes"]) + len(state["suffixes"]) == 1

    # Augment -> Magic (1P + 1S)
    res = crafting.apply_craft_step(state, "augment", rng=rng, data=synth_data)
    assert res["ok"] is True
    state = res["state"]
    assert len(state["prefixes"]) == 1 and len(state["suffixes"]) == 1

    # Regal -> Rare (3 mods)
    res = crafting.apply_craft_step(state, "regal", rng=rng, data=synth_data)
    assert res["ok"] is True
    state = res["state"]
    assert state["rarity"] == "rare"
    assert len(state["prefixes"]) + len(state["suffixes"]) == 3

    # Sinistral Exaltation forces a Prefix
    p_before = len(state["prefixes"])
    res = crafting.apply_craft_step(
        state, "exalt", omens=["omen_sinistral_exaltation"], rng=rng, data=synth_data
    )
    assert res["ok"] is True
    state = res["state"]
    assert len(state["prefixes"]) == p_before + 1

    # Fracture locks one modifier so Annul/Chaos cannot remove it
    res = crafting.apply_craft_step(state, "fracture", rng=rng, data=synth_data)
    assert res["ok"] is True
    state = res["state"]
    assert len(state["fractured_ids"]) == 1
    locked_id = state["fractured_ids"][0]

    # Remove mod refuses fractured mod
    res = crafting.apply_craft_step(state, "remove_mod", mod_id=locked_id, data=synth_data)
    assert res["ok"] is False

    # Whittling Chaos removes lowest iLvl non-fractured mod
    removable = [m for m in [*state["prefixes"], *state["suffixes"]] if m["id"] != locked_id]
    min_lvl = min(m["level"] for m in removable)
    res = crafting.apply_craft_step(state, "chaos", omens=["omen_whittling"], rng=rng, data=synth_data)
    assert res["ok"] is True
    assert locked_id in [m["id"] for m in [*res["state"]["prefixes"], *res["state"]["suffixes"]]]
    assert len([m for m in removable if m["level"] == min_lvl]) >= 1

    # Reset
    res = crafting.apply_craft_step(res["state"], "reset", data=synth_data)
    assert res["ok"] is True
    assert res["state"]["rarity"] == "normal"
    assert res["state"]["prefixes"] == [] and res["state"]["suffixes"] == []


def test_alchemy_desecrate_essence_and_greater_exalt(synth_data):
    rng = random.Random(7)
    base_state = {"base_name": "Dualstring Bow", "ilvl": 82, "quality": 20, "rarity": "normal", "prefixes": [], "suffixes": [], "fractured_ids": [], "history": []}

    alch = crafting.apply_craft_step(base_state, "alchemy", rng=rng, data=synth_data)
    assert alch["ok"] is True
    assert alch["state"]["rarity"] == "rare"
    assert 4 <= len(alch["state"]["prefixes"]) + len(alch["state"]["suffixes"]) <= 6

    # Essence guarantees its mod on a normal item
    ess = crafting.apply_craft_step(
        base_state,
        "essence",
        essence_id="Metadata/Items/Currency/CurrencyEssencePhysical",
        rng=rng,
        data=synth_data,
    )
    assert ess["ok"] is True
    assert ess["state"]["rarity"] == "rare"
    assert ess["state"]["prefixes"][0]["id"] == "LocalAddedPhys2"

    # Greater Exaltation adds 2 mods at once
    ex = crafting.apply_craft_step(
        ess["state"],
        "exalt",
        omens=["omen_greater_exaltation"],
        rng=rng,
        data=synth_data,
    )
    assert ex["ok"] is True
    assert len(ex["state"]["prefixes"]) + len(ex["state"]["suffixes"]) == 3

    # Homogenising Exaltation with only physical/attack mod on item excludes pure attribute Dexterity
    hom = crafting.apply_craft_step(
        ess["state"],
        "exalt",
        omens=["omen_homogenising_exaltation"],
        rng=rng,
        data=synth_data,
    )
    assert hom["ok"] is True
    added = [m for m in [*hom["state"]["prefixes"], *hom["state"]["suffixes"]] if m["id"] != "LocalAddedPhys2"]
    assert added[0]["id"] != "Dex1"

    # Desecrate adds a suffix when dextral necromancy is enabled
    des = crafting.apply_craft_step(
        ess["state"],
        "desecrate",
        omens=["omen_dextral_necromancy"],
        rng=rng,
        data=synth_data,
    )
    assert des["ok"] is True
    assert len(des["state"]["suffixes"]) == 1


def test_odds_calculations(synth_data):
    empty_rare = {"base_name": "Dualstring Bow", "ilvl": 82, "quality": 20, "rarity": "rare", "prefixes": [], "suffixes": [], "fractured_ids": [], "history": []}

    # Sinistral Exaltation limits pool to 5 prefix tiers (3 phys + 1 pct + 1 fire)
    odds_single = crafting.calculate_craft_odds(
        empty_rare,
        "exalt",
        [{"group": "LocalPhysicalDamagePercent"}],
        omens=["omen_sinistral_exaltation"],
        data=synth_data,
    )
    assert odds_single["ok"] is True
    assert odds_single["pool_count"] == 5
    assert odds_single["matching_count"] == 1
    assert math.isclose(odds_single["p_hit"], 0.2, rel_tol=1e-4)
    assert odds_single["expected_attempts"] == 5.0

    # Greater + Sinistral Exaltation gives 2 rolls without replacement: 1 - (4/5)*(3/4) = 0.4
    odds_double = crafting.calculate_craft_odds(
        empty_rare,
        "exalt",
        [{"group": "LocalPhysicalDamagePercent"}],
        omens=["omen_sinistral_exaltation", "omen_greater_exaltation"],
        data=synth_data,
    )
    assert math.isclose(odds_double["p_hit"], 0.4, rel_tol=1e-4)

    # Essence guarantees 100% hit for its target group
    odds_ess = crafting.calculate_craft_odds(
        empty_rare,
        "essence",
        [{"group": "LocalAddedPhysicalDamage"}],
        essence_id="Metadata/Items/Currency/CurrencyEssencePhysical",
        data=synth_data,
    )
    assert odds_ess["p_hit"] == 1.0
    assert odds_ess["expected_attempts"] == 1.0

    # Concretize helper replaces ranges with midpoints
    assert crafting.concretize_mod_line("+(80-99) to maximum Life") == "+90 to maximum Life"


def test_craft_api_endpoints(synth_data):
    from app.main import app

    client = TestClient(app)
    with patch("app.crafting.get_crafting_data", return_value=synth_data):
        r_bases = client.get("/api/craft/bases")
        assert r_bases.status_code == 200
        assert r_bases.json()["available"] is True
        assert r_bases.json()["bases"][0]["name"] == "Dualstring Bow"

        r_pool = client.get("/api/craft/pool", params={"base": "Dualstring Bow", "ilvl": 82})
        assert r_pool.status_code == 200
        assert len(r_pool.json()["prefixes"]) == 3

        r_step = client.post(
            "/api/craft/step",
            json={
                "state": {"base_name": "Dualstring Bow", "ilvl": 82, "quality": 20, "rarity": "normal", "prefixes": [], "suffixes": [], "fractured_ids": [], "history": []},
                "action": "transmute",
                "tier": "normal",
            },
        )
        assert r_step.status_code == 200
        assert r_step.json()["ok"] is True

        r_odds = client.post(
            "/api/craft/odds",
            json={
                "state": {"base_name": "Dualstring Bow", "ilvl": 82, "quality": 20, "rarity": "rare", "prefixes": [], "suffixes": [], "fractured_ids": [], "history": []},
                "action": "exalt",
                "target_groups": [{"group": "LocalPhysicalDamagePercent"}],
                "omens": ["omen_sinistral_exaltation"],
            },
        )
        assert r_odds.status_code == 200
        assert math.isclose(r_odds.json()["p_hit"], 0.2, rel_tol=1e-4)


@pytest.mark.skipif(find_pob2_install() is None, reason="Local PoB2 install not available")
def test_real_local_pob2_data_loads():
    data = crafting.get_crafting_data()
    assert data["available"] is True
    assert len(data["bases"]) > 100
    assert len(data["mods"]) > 500
    pool = crafting.get_mod_pool("Dualstring Bow", 82)
    assert pool["base"] is not None
    assert len(pool["prefixes"]) > 5
    assert len(pool["suffixes"]) > 5
    assert len(pool["essences"]) > 0
