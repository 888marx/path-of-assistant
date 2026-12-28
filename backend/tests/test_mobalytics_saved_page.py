"""Saved Mobalytics pages: the manual way in while Mobalytics blocks automated requests.

The user opens the build link in their own browser and saves the page (Ctrl+S); the app then
reads that local text. Nothing here fetches mobalytics.gg or works around its bot wall.
"""

from __future__ import annotations

import base64
import json

import pytest
from fastapi.testclient import TestClient

import app.main as main_mod
from app.build_guide import parse_guide
from app.mobalytics_parser import parse_saved_mobalytics_page
from app.sessions import SessionStore

BUILD_URL = "https://mobalytics.gg/poe-2/builds/shadow-impale?weaponSet=set1"


def _state() -> dict:
    """A minimal PoE 2 build state in the shape the site stores in its page globals."""
    return {
        "poe2State": {
            "apollo": {
                "graphqlV2": {
                    "queries": [
                        {
                            "state": {
                                "data": [
                                    {
                                        "game": {
                                            "documents": {
                                                "userGeneratedDocumentBySlug": {
                                                    "data": {
                                                        "tags": {"data": [{"name": "Assassin"}]},
                                                        "data": {
                                                            "name": "Shadow Impale",
                                                            "buildVariants": {
                                                                "values": [
                                                                    {
                                                                        "id": "v1",
                                                                        "equipment": {
                                                                            "helmet": {
                                                                                "commonItem": {
                                                                                    "name": "Twilight Tiara",
                                                                                    "slug": "twilight-tiara",
                                                                                    "isUnique": True,
                                                                                    "stats": [
                                                                {"name": "Energy Shield", "value": "43"}
                                                            ],
                                                                                    "modifiers": ["+43 to maximum Energy Shield"],
                                                                                }
                                                                            }
                                                                        },
                                                                        "passiveTree": {"mainTree": {"selectedSlugs": ["node-13829"]}},
                                                                    }
                                                                ]
                                                            },
                                                        },
                                                    }
                                                }
                                            }
                                        }
                                    }
                                ]
                            }
                        }
                    ]
                }
            }
        }
    }


def _saved_page(state: dict, canonical: bool = True) -> str:
    head = f'<link rel="canonical" href="{BUILD_URL}">' if canonical else ""
    return (
        "<!doctype html><html><head>" + head
        + f"<script>window.__PRELOADED_STATE__ = {json.dumps(state)};</script>"
        + "</head><body>gear list</body></html>"
    )


def test_saved_page_parses_build_and_url():
    parsed = parse_saved_mobalytics_page(_saved_page(_state()), "whatever.html")
    assert parsed["url"] == BUILD_URL
    assert parsed["title"] == "Shadow Impale"
    assert parsed["class_name"] == "Shadow"
    assert parsed["ascendancy"] == "Assassin"
    items = parsed["variants"][0]["items"]
    assert items and items[0]["name"] == "Twilight Tiara"


def test_saved_page_falls_back_to_next_data():
    # No __PRELOADED_STATE__: the site may keep the build data in another global now.
    state = {"props": {"pageProps": {"state": _state()}}}
    html = (
        "<!doctype html><html><head></head><body>"
        + f'<script id="__NEXT_DATA__" type="application/json">{json.dumps(state)}</script>'
        + "</body></html>"
    )
    parsed = parse_saved_mobalytics_page(html, "next-data-page.html")
    assert parsed["title"] == "Shadow Impale"
    assert parsed["url"] == "next-data-page.html"


def test_saved_page_rejects_unrelated_file():
    with pytest.raises(ValueError, match="saved Mobalytics build page"):
        parse_saved_mobalytics_page("<!doctype html><html><body>hello</body></html>", "notes.html")


def test_parse_guide_routes_saved_page():
    guide = parse_guide("shadow-impale.html", _saved_page(_state()).encode("utf-8"))
    assert guide["name"] == "Shadow Impale"
    assert "helmet" in guide["stages"][0]["slots"]
    assert guide["stages"][0]["slots"]["helmet"][0]["unique"] == "Twilight Tiara"


def test_parse_guide_rejects_other_html():
    with pytest.raises(ValueError, match="not a Mobalytics"):
        parse_guide("notes.html", b"<!doctype html><html><body>hello</body></html>")


def _payload() -> str:
    return base64.b64encode(_saved_page(_state()).encode("utf-8")).decode("ascii")


def test_saved_page_endpoint(monkeypatch, tmp_path):
    store = SessionStore(tmp_path / "s.db")
    monkeypatch.setattr(main_mod, "session_store", store)
    client = TestClient(main_mod.app)
    resp = client.post(
        "/api/mobalytics/parse-file",
        json={"filename": "shadow-impale.html", "content_base64": _payload()},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["title"] == "Shadow Impale"
    assert body["session"]["id"]
    assert body["session"]["env_key"] == BUILD_URL


def test_saved_page_endpoint_binds_empty_session(monkeypatch, tmp_path):
    store = SessionStore(tmp_path / "s.db")
    monkeypatch.setattr(main_mod, "session_store", store)
    session = store.create_session()
    client = TestClient(main_mod.app)
    resp = client.post(
        "/api/mobalytics/parse-file",
        json={"filename": "shadow-impale.html", "content_base64": _payload(), "session_id": session["id"]},
    )
    assert resp.status_code == 200
    bound = resp.json()["session"]
    assert bound["id"] == session["id"]
    assert bound["env_key"] == BUILD_URL


def test_saved_page_endpoint_rejects_garbage():
    client = TestClient(main_mod.app)
    payload = base64.b64encode(b"<!doctype html><html><body>hello</body></html>").decode("ascii")
    resp = client.post(
        "/api/mobalytics/parse-file",
        json={"filename": "notes.html", "content_base64": payload},
    )
    assert resp.status_code == 400
    assert "saved Mobalytics" in resp.json()["detail"]