"""The Path of Exile account stays signed in on its own.

Covers the keep-alive refresh (the watcher warms the token before it can expire), the
re-adoption of newer Path of Building tokens when the assistant's own refresh token is
used up, and the token store round-trip. No network: the HTTP client is faked.
"""

import json
import time
import urllib.request
from urllib.parse import parse_qs, urlparse

import pytest

from app import poe_account as mod


class FakeResponse:
    def __init__(self, status=200, payload=None):
        self.status_code = status
        self._payload = payload or {}
        self.text = json.dumps(self._payload)
        self.headers = {}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise ValueError(f"HTTP {self.status_code}")

    def json(self):
        return self._payload


class FakeClient:
    """Answers the token endpoint; refresh tokens listed in ``dead`` are refused (400)."""

    def __init__(self, dead=()):
        self.dead = set(dead)
        self.posts = []

    def post(self, url, data):
        # Accept dict form bodies (standard httpx) as well as urlencoded strings.
        params = dict(data) if isinstance(data, dict) else {k: v[0] for k, v in parse_qs(data).items()}
        self.posts.append(params)
        token = params.get("refresh_token") or params.get("code") or ""
        if token in self.dead:
            return FakeResponse(400, {"error": "invalid_grant"})
        return FakeResponse(
            200,
            {
                "access_token": f"access-for-{token}",
                "refresh_token": f"fresh-for-{token}",
                "expires_in": 36000,
            },
        )

    def get(self, url, headers=None):
        return FakeResponse(200, {"characters": []})

    def close(self):
        pass


def _settings_xml(tmp_path, refresh="pob2-refresh", token="pob2-access", expiry=None):
    """A PoB2 Settings.xml with an <Accounts> node, as the real one keeps it."""
    path = tmp_path / "Settings.xml"
    expiry = int(expiry if expiry is not None else time.time() + 7200)
    path.write_text(
        f'<Settings><Accounts lastRefreshToken="{refresh}" lastToken="{token}" '
        f'tokenExpiry="{expiry}" lastRealm="PoE2"/></Settings>',
        encoding="utf-8",
    )
    return path


def _account(monkeypatch, tmp_path):
    """A PoeAccount with a fake HTTP client and a token file inside tmp_path."""
    monkeypatch.setattr(mod, "TOKEN_FILE", tmp_path / "poe_account.json")
    account = mod.PoeAccount()
    account._client = FakeClient()
    return account


def test_token_store_round_trip(monkeypatch, tmp_path):
    account = _account(monkeypatch, tmp_path)
    with account._lock:
        account._store.access_token = "a1"
        account._store.refresh_token = "r1"
        account._store.expires_at = int(time.time() + 3600)
        account._store.source = "oauth-login"
        account._store.save()
    reloaded = mod.TokenStore()
    reloaded.load()
    assert reloaded.usable()
    assert (reloaded.access_token, reloaded.refresh_token) == ("a1", "r1")
    assert reloaded.source == "oauth-login"


def test_keep_alive_refreshes_before_expiry(monkeypatch, tmp_path):
    """The watcher's call refreshes a token that is inside the keep-alive margin."""
    account = _account(monkeypatch, tmp_path)
    with account._lock:
        account._store.refresh_token = "live-refresh"
        account._store.expires_at = int(time.time() + 60)  # inside the 1h margin
        account._store.updated_at = time.time()
        account._store.save()
    assert account.keep_alive() is True
    assert account._store.access_token == "access-for-live-refresh"
    assert account._store.refresh_token == "fresh-for-live-refresh"
    assert account._store.expires_at > time.time() + 3000
    # and the refreshed store survives a restart
    reloaded = mod.TokenStore()
    reloaded.load()
    assert reloaded.access_token == "access-for-live-refresh"


def test_keep_alive_does_not_churn_a_healthy_token(monkeypatch, tmp_path):
    account = _account(monkeypatch, tmp_path)
    with account._lock:
        account._store.refresh_token = "live-refresh"
        account._store.expires_at = int(time.time() + 7200)  # far beyond the margin
        account._store.updated_at = time.time()
        account._store.save()
    before = len(account._client.posts)
    assert account.keep_alive() is True
    assert len(account._client.posts) == before  # no refresh, no token rotation


def test_keep_alive_unknown_expiry_is_at_most_hourly(monkeypatch, tmp_path):
    account = _account(monkeypatch, tmp_path)
    with account._lock:
        account._store.refresh_token = "live-refresh"
        account._store.expires_at = 0  # PoB2 left the expiry empty
        account._store.updated_at = time.time() - 60  # refreshed a minute ago
        account._store.save()
    before = len(account._client.posts)
    assert account.keep_alive() is True
    assert len(account._client.posts) == before


def test_dead_refresh_token_readopts_newer_pob2_tokens(monkeypatch, tmp_path):
    """The assistant's refresh token is used up; PoB2 saved newer ones: adopt, no login needed."""
    settings = _settings_xml(tmp_path, refresh="pob2-fresh", token="pob2-access")
    monkeypatch.setattr(mod, "_settings_candidates", lambda: [settings])
    account = _account(monkeypatch, tmp_path)
    account._client = FakeClient(dead={"assistant-dead"})
    with account._lock:
        account._store.refresh_token = "assistant-dead"
        account._store.access_token = ""
        account._store.expires_at = 0
        account._store.source = "oauth-login"
        # The assistant last saved its tokens before PoB2 wrote its Settings.xml.
        account._store.updated_at = time.time() - 7200
        account._store.save()
    assert account.keep_alive() is True
    assert account._store.source == "pob2-settings"
    assert account._store.refresh_token == "fresh-for-pob2-fresh"
    assert account._store.access_token == "access-for-pob2-fresh"


def test_older_pob2_tokens_are_not_adopted(monkeypatch, tmp_path):
    """PoB2's Settings.xml is older than the assistant's own save: keep the assistant's copy."""
    settings = _settings_xml(tmp_path, refresh="pob2-old")
    monkeypatch.setattr(mod, "_settings_candidates", lambda: [settings])
    account = _account(monkeypatch, tmp_path)
    with account._lock:
        account._store.refresh_token = "assistant-live"
        account._store.expires_at = int(time.time() + 3600)
        account._store.source = "oauth-login"
        account._store.updated_at = time.time() + 60  # saved after the Settings.xml was written
        account._store.save()
    assert mod.rebootstrap_from_pob2(account._store) is False
    assert account._store.refresh_token == "assistant-live"
    assert account._store.source == "oauth-login"


def test_expired_pob2_tokens_are_ignored(monkeypatch, tmp_path):
    settings = _settings_xml(tmp_path, refresh="pob2-dead", expiry=int(time.time() - 10))
    monkeypatch.setattr(mod, "_settings_candidates", lambda: [settings])
    account = _account(monkeypatch, tmp_path)
    assert account.rebootstrap() is False


def test_bootstrap_only_when_no_tokens(monkeypatch, tmp_path):
    settings = _settings_xml(tmp_path, refresh="pob2-fresh")
    monkeypatch.setattr(mod, "_settings_candidates", lambda: [settings])
    account = _account(monkeypatch, tmp_path)
    assert account.rebootstrap() is True  # nothing stored yet: adopt
    assert account._store.source == "pob2-settings"
    # a second bootstrap keeps what is already there (no churn)
    assert mod.bootstrap_from_pob2(account._store) is False
    assert account._store.refresh_token == "pob2-fresh"


def test_oauth_login_flow_exchanges_code_and_logs_in(monkeypatch, tmp_path):
    account = _account(monkeypatch, tmp_path)
    try:
        url = account.start_login()
        assert account.status()["login_started"] is True
        qs = parse_qs(urlparse(url).query)
        redirect_uri = qs["redirect_uri"][0]
        state = qs["state"][0]

        with urllib.request.urlopen(f"{redirect_uri}/?code=oauth-code-123&state={state}", timeout=3) as resp:
            assert resp.status == 200

        deadline = time.time() + 3.0
        while time.time() < deadline and not account.status()["logged_in"]:
            time.sleep(0.05)

        status = account.status()
        assert status["logged_in"] is True
        assert status["login_error"] is None
        assert account._store.access_token == "access-for-oauth-code-123"
        assert account._store.refresh_token == "fresh-for-oauth-code-123"
        assert account._store.source == "oauth-login"
        assert account._client.posts[-1]["grant_type"] == "authorization_code"
    finally:
        account.close()


def test_oauth_login_records_error_on_token_failure(monkeypatch, tmp_path):
    account = _account(monkeypatch, tmp_path)
    account._client = FakeClient(dead={"bad-code"})
    try:
        url = account.start_login()
        qs = parse_qs(urlparse(url).query)
        redirect_uri = qs["redirect_uri"][0]
        state = qs["state"][0]

        with urllib.request.urlopen(f"{redirect_uri}/?code=bad-code&state={state}", timeout=3) as resp:
            assert resp.status == 200

        deadline = time.time() + 3.0
        while time.time() < deadline and account.status()["login_started"]:
            time.sleep(0.05)

        status = account.status()
        assert status["logged_in"] is False
        assert status["login_error"]
    finally:
        account.close()