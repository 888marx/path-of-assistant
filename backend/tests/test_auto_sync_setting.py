"""Tests for the auto_sync_on_level_up app setting."""

from __future__ import annotations

from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from app import app_settings
from app.tools import trade_price


def test_auto_sync_setting_default_and_persist(tmp_path: Path):
    settings_file = tmp_path / "app_settings.json"
    with patch.object(trade_price, "SETTINGS_FILE", settings_file):
        assert app_settings.auto_sync_on_level_up_enabled() is False

        from app.main import app

        client = TestClient(app)
        r_get = client.get("/api/settings")
        assert r_get.status_code == 200
        assert r_get.json()["auto_sync_on_level_up"] is False

        r_put = client.put("/api/settings", json={"auto_sync_on_level_up": True})
        assert r_put.status_code == 200
        assert r_put.json()["auto_sync_on_level_up"] is True
        assert app_settings.auto_sync_on_level_up_enabled() is True

        r_off = client.put("/api/settings", json={"auto_sync_on_level_up": False})
        assert r_off.status_code == 200
        assert r_off.json()["auto_sync_on_level_up"] is False
