from __future__ import annotations

import json
import time
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from app import poe_account as poe_mod


def _make_account(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> poe_mod.PoeAccount:
    monkeypatch.setattr(poe_mod, "DATA_DIR", tmp_path)
    monkeypatch.setattr(poe_mod, "TOKEN_FILE", tmp_path / "poe_account.json")
    monkeypatch.setattr(poe_mod, "CHARACTERS_CACHE_FILE", tmp_path / "poe_characters_cache.json")
    monkeypatch.setattr(poe_mod, "_MIN_GAP_LIST_S", 0.0)
    monkeypatch.setattr(poe_mod, "_MIN_GAP_CHARACTER_S", 0.0)
    acc = poe_mod.PoeAccount()
    acc._store.access_token = "tok"
    acc._store.refresh_token = "ref"
    acc._store.expires_at = int(time.time()) + 3600
    return acc


def test_characters_uses_memory_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    acc = _make_account(tmp_path, monkeypatch)
    resp = MagicMock()
    resp.status_code = 200
    resp.json.return_value = {"characters": [{"name": "FeteDuSlip", "level": 91}]}
    calls = []
    monkeypatch.setattr(acc._client, "get", lambda *a, **k: (calls.append(a[0]), resp)[1])

    first = acc.characters()
    second = acc.characters()
    assert first == second == [{"name": "FeteDuSlip", "level": 91}]
    assert len(calls) == 1
    assert (tmp_path / "poe_characters_cache.json").exists()


def test_429_sets_cooldown_no_retry_and_falls_back_to_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    acc = _make_account(tmp_path, monkeypatch)
    ok_resp = MagicMock()
    ok_resp.status_code = 200
    ok_resp.json.return_value = {"characters": [{"name": "CachedChar", "level": 91}]}

    rl_resp = MagicMock()
    rl_resp.status_code = 429
    rl_resp.headers = {"Retry-After": "90"}

    calls = []
    responses = [ok_resp, rl_resp]

    def fake_get(*a, **k):
        calls.append(a[0])
        return responses.pop(0)

    monkeypatch.setattr(acc._client, "get", fake_get)

    assert acc.characters() == [{"name": "CachedChar", "level": 91}]
    # Force refresh hits 429 -> sets cooldown, does NOT retry, returns cached characters
    assert acc.characters(force=True) == [{"name": "CachedChar", "level": 91}]
    assert len(calls) == 2
    assert acc.is_rate_limited("character-list") is True

    # Calling _get while rate-limited raises immediately with 0 extra HTTP requests
    with pytest.raises(RuntimeError, match="rate-limiting"):
        acc._get("/character/poe2", "character-list", 0.0)
    assert len(calls) == 2


def test_disk_cache_fallback_when_memory_cache_empty(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    acc = _make_account(tmp_path, monkeypatch)
    (tmp_path / "poe_characters_cache.json").write_text(
        json.dumps({"updated_at": time.time(), "characters": [{"name": "DiskChar"}]}),
        encoding="utf-8",
    )
    rl_resp = MagicMock()
    rl_resp.status_code = 429
    rl_resp.headers = {}
    monkeypatch.setattr(acc._client, "get", lambda *a, **k: rl_resp)

    assert acc.characters() == [{"name": "DiskChar"}]
    assert acc.is_rate_limited("character-list") is True


def test_logout_clears_characters_cache(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    acc = _make_account(tmp_path, monkeypatch)
    acc._characters_cache = (time.time(), [{"name": "Char"}])
    acc._rate_limited_until["character-list"] = time.time() + 60
    (tmp_path / "poe_characters_cache.json").write_text("{}", encoding="utf-8")

    acc.logout()
    assert acc._characters_cache is None
    assert acc._rate_limited_until == {}
    assert not (tmp_path / "poe_characters_cache.json").exists()
