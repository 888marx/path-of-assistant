from __future__ import annotations

import asyncio
import json
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from app.tools import trade_market
from app.tools.trade import build_trade_query
from app.tools.trade_market import build_buy_link, clean_text, rank_listings
from app.tools.trade_price import RateGuard, price_check
from tests.test_trade import DATA
from tests.test_trade_price import _price_check_on, SEARCH_HEADERS, FETCH_HEADERS  # noqa: F401


def _decoded_payload(url: str) -> dict:
    parsed = urlparse(url)
    return json.loads(parse_qs(parsed.query)["q"][0])


# "+80 to maximum Life" resolves to this trade stat; a listing mod carries it as
# "stat.explicit.stat_3299347043".
WANTED_ID = "explicit.stat_3299347043"
WANTED = {"description": "+80 to maximum Life", "hash": f"stat.{WANTED_ID}"}


def mod(text: str, stat_id: str) -> dict:
    return {"description": text, "hash": f"stat.{stat_id}", "domain": 0,
            "mods": [{"level": 1, "magnitudes": [{"min": "31", "max": "33"}]}]}


def rich_listing(amount, currency="chaos", mods=None, name="Good Ring", base="Emerald Ring",
                 seller="Seller#123", online=True, price_type="~b/o"):
    return {
        "listing": {
            "price": {"type": price_type, "amount": amount, "currency": currency},
            "indexed": "2026-12-20T10:00:00Z",
            "account": {"name": seller, "online": online},
        },
        "item": {"name": name, "typeLine": base, "ilvl": 75, "frameTypeId": 3, "explicitMods": mods or []},
    }


def _ring_link():
    return build_trade_query({"category": "ring", "stats": ["+80 to maximum Life"],
                              "max_price": 5, "price_currency": "divine"}, DATA)


# --- clean_text and mod ids -------------------------------------------------------------


def test_clean_text_resolves_link_markup():
    assert clean_text("+31 to [Dexterity|Dexterity]") == "+31 to Dexterity"
    assert clean_text("Adds 12 to 21 [Physical|Physical Damage] to [Attack|Attacks]") == \
        "Adds 12 to 21 Physical Damage to Attacks"
    assert clean_text(None) == ""
    assert clean_text("plain mod") == "plain mod"


def test_stat_id_is_stripped_from_the_listing_hash():
    # A listing mod hash is "stat.explicit.stat_X"; the trade query uses "explicit.stat_X".
    link = _ring_link()
    assert trade_market.wanted_stat_ids(link) == {WANTED_ID}
    listing = rich_listing(4, mods=[WANTED, mod("+30 to Dexterity", "explicit.stat_999")])
    ids = {m["id"] for m in trade_market.listing_mods(listing["item"]) if m["id"]}
    assert ids == {WANTED_ID, "explicit.stat_999"}


# --- buy link ----------------------------------------------------------------------------


def test_buy_link_caps_price_at_the_listing_and_keeps_the_search():
    link = _ring_link()
    original = link["query"]["query"]
    buy = build_buy_link(link, rich_listing(3, "chaos", mods=[WANTED]))
    assert buy is not None
    payload = _decoded_payload(buy["url"])
    q = payload["query"]
    # the price cap is the listing's own price in its own currency (the search asked 5 divine)
    assert q["filters"]["trade_filters"]["filters"]["price"] == {"max": 3, "option": "chaos"}
    # everything else the search asked for is untouched
    assert q["filters"]["type_filters"] == original["filters"]["type_filters"]
    assert q["stats"] == original["stats"]
    assert payload["sort"] == {"price": "asc"}
    assert buy["league"] == link["league"]
    assert buy["url"].startswith("https://www.pathofexile.com/trade2/search/poe2/Conquerors%20of%20Wraeclast?q=")
    assert "contact the seller" in buy["note"]


def test_buy_link_adds_a_cap_when_the_search_has_none():
    link = build_trade_query({"category": "ring", "stats": ["+80 to maximum Life"]}, DATA)
    assert "price" not in link["query"]["query"].get("filters", {}).get("trade_filters", {}).get("filters", {})
    buy = build_buy_link(link, rich_listing(2, "chaos"))
    payload = _decoded_payload(buy["url"])
    assert payload["query"]["filters"]["trade_filters"]["filters"]["price"] == {"max": 2, "option": "chaos"}


def test_buy_link_needs_a_usable_price():
    link = _ring_link()
    assert build_buy_link(link, {"listing": {}, "item": {}}) is None
    assert build_buy_link(link, rich_listing(-1)) is None
    assert build_buy_link(link, rich_listing("abc")) is None
    assert build_buy_link(link, {"listing": {"price": {"amount": 3}}, "item": {}}) is None  # no currency


# --- ranking ----------------------------------------------------------------------------


def test_rank_listings_prefers_the_wanted_mods_over_a_cheaper_item():
    link = build_trade_query({"category": "ring", "stats": ["+80 to maximum Life"]}, DATA)
    cheap = rich_listing(1, name="Cheap Ring")
    deal = rich_listing(4, name="Deal Ring", mods=[WANTED, mod("+30 to Dexterity", "explicit.stat_999")])
    unpriced = {"listing": {}, "item": {"name": "No Price"}}
    out = rank_listings([cheap, deal, unpriced], link)
    # the deal has the wanted mod so it ranks first despite costing more; unpriced is dropped
    assert [x["item"]["name"] for x in out] == ["Deal Ring", "Cheap Ring"]
    assert out[0]["matched_wanted"] == ["+80 to maximum Life"]
    assert out[0]["buy_link"] is not None
    assert out[1]["matched_wanted"] == []
    assert out[1]["buy_link"] is not None


def test_rank_listings_reports_seller_buyout_and_caps_at_the_limit():
    link = build_trade_query({"category": "ring"}, DATA)
    items = [rich_listing(1 + i, name=f"Ring {i}", seller=f"S{i}#0", online=i % 2 == 0) for i in range(8)]
    out = rank_listings(items, link)
    assert len(out) == trade_market.LISTINGS_SHOWN  # 8 listings, only 5 shown
    assert out[0]["seller"] == "S0#0" and out[0]["seller_online"] is True
    assert out[0]["buyout"] is True  # default price_type "~b/o"
    assert all(x["price"]["currency"] == "chaos" for x in out)


def test_rank_listings_is_empty_without_listings_or_prices():
    link = build_trade_query({"category": "ring"}, DATA)
    assert rank_listings([], link) == []
    assert rank_listings([{"listing": {}, "item": {}}], link) == []
    assert rank_listings([rich_listing(0)], link)[0]["price"]["amount"] == 0  # a 0-price listing is kept


# --- price check integration --------------------------------------------------------------


def test_price_check_returns_buyable_listings(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(200, headers=SEARCH_HEADERS,
                                  json={"id": "Q1", "total": 3, "result": ["a", "b", "c"]})
        return httpx.Response(200, headers=FETCH_HEADERS, json={"result": [
            rich_listing(1, name="Cheap Ring"),
            rich_listing(4, name="Deal Ring", mods=[WANTED]),
            rich_listing(10, name="Pricey Ring"),
        ]})

    spec = {"category": "ring", "stats": ["+80 to maximum Life"]}
    state = tmp_path / "state.json"

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await price_check(spec, client=client, guard=RateGuard(state_path=state), data=DATA)

    out = asyncio.run(run())
    assert out["total"] == 3
    assert out["listings"], "price check should rank buyable listings"
    # the listing with the wanted mod ranks first even though it is not the cheapest
    assert out["listings"][0]["item"]["name"] == "Deal Ring"
    assert out["listings"][0]["matched_wanted"] == ["+80 to maximum Life"]
    assert out["listings"][0]["buy_link"]["url"].startswith("https://www.pathofexile.com/trade2/search/poe2/")
    assert all(x["buy_link"] for x in out["listings"])
    # the plain price summary is still there alongside the new field
    assert out["cheapest_price"]["currency"] == "chaos"


def test_price_check_with_no_matches_has_empty_listings(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        if request.method == "POST":
            return httpx.Response(200, headers=SEARCH_HEADERS, json={"id": "Q1", "total": 0, "result": []})
        raise AssertionError("no fetch should be sent")

    state = tmp_path / "state.json"

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await price_check({"category": "ring"}, client=client, guard=RateGuard(state_path=state), data=DATA)

    out = asyncio.run(run())
    assert out["total"] == 0
    assert out["listings"] == []