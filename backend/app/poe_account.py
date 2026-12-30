"""Path of Exile account login and character fetching — the same GGG OAuth login Path of Building uses.

Path of Building 2 signs in through GGG's OAuth (``client_id=pob``, PKCE, scopes
``account:profile account:leagues account:characters account:trade``) and reads the user's
characters from ``https://api.pathofexile.com/character/poe2``. This module does the same for
the assistant:

* when the installed PoB2 is already signed in, its tokens are adopted **read-only** (PoB2's
  own files are never written), so characters sync without a second login;
* otherwise the user signs in here: the same authorize URL and PKCE flow as PoB2, with a local
  ``http://localhost:<port>`` redirect server, the way PoB2's ``LaunchServer.lua`` does it.

Tokens live in ``backend/data/poe_account.json`` (gitignored; never committed). When the API
answers 401 the stored token is refreshed with the refresh-token grant exactly as PoB2's
``ValidateAuth`` does. GGG rotates refresh tokens, so a login adopted from PoB2 may eventually
make Path of Building ask to sign in again — the one trade-off of sharing the tokens; every
failure path here falls back to re-reading PoB2's Settings.xml before asking for a new login.

The account stays signed in on its own: the character watch loop calls ``keep_alive()`` every
minute, which refreshes the access token before it can expire and re-adopts newer PoB2 tokens
whenever the assistant's own refresh token has been used up.
"""

from __future__ import annotations

import base64
import hashlib
import json
import logging
import os
import queue
import secrets
import threading
import time
import xml.etree.ElementTree as ET
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any
from urllib.parse import quote

import httpx

from app.pob_engine import find_pob2_install

BACKEND_DIR = Path(__file__).resolve().parents[2]
DATA_DIR = BACKEND_DIR / "data"
TOKEN_FILE = DATA_DIR / "poe_account.json"
CHARACTERS_CACHE_FILE = DATA_DIR / "poe_characters_cache.json"

AUTHORIZE_URL = "https://www.pathofexile.com/oauth/authorize"
TOKEN_URL = "https://www.pathofexile.com/oauth/token"
API_BASE = "https://api.pathofexile.com"
CLIENT_ID = "pob"
SCOPES = ["account:profile", "account:leagues", "account:characters", "account:trade"]
CHARACTER_PATH = "/character/poe2"

# Ports PoB2's own redirect server tries (LaunchServer.lua); the same range keeps the two
# from colliding only while PoB2's login window is open, and the flow falls back to any free port.
_REDIRECT_PORTS = range(49082, 49096)
_LOGIN_TIMEOUT_S = 300.0

# Courtesy spacing between calls to the character API (GGG's own limits arrive in the response
# headers; these are the floor the poll loops keep to).
_MIN_GAP_LIST_S = 5.0
_MIN_GAP_CHARACTER_S = 2.0
_CHARACTERS_CACHE_TTL_S = 120.0
_DEFAULT_429_COOLDOWN_S = 60.0
_MAX_429_COOLDOWN_S = 300.0
_MIN_429_COOLDOWN_S = 10.0

# Keep-alive: the watcher refreshes the token an hour before it can expire, so the account
# stays signed in without ever waiting on a 401 mid-sync.
_KEEP_ALIVE_MARGIN_S = 3600.0
# When PoB2 leaves the expiry unknown, a refresh is still at most once per hour.
_UNKNOWN_EXPIRY_GAP_S = 3600.0

logger = logging.getLogger(__name__)


@dataclass
class TokenStore:
    """The account's tokens, saved between restarts in ``backend/data/poe_account.json``."""

    access_token: str = ""
    refresh_token: str = ""
    expires_at: int = 0  # epoch seconds, like PoB2's tokenExpiry
    realm: str = "PoE2"
    source: str = ""  # "pob2-settings" when adopted from the PoB2 install, "oauth-login" when signed in here
    updated_at: float = 0.0
    _lock: threading.Lock = field(default_factory=threading.Lock, repr=False)

    def load(self) -> None:
        with self._lock:
            if not TOKEN_FILE.exists():
                return
            try:
                data = json.loads(TOKEN_FILE.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                return
        self.access_token = str(data.get("access_token") or "")
        self.refresh_token = str(data.get("refresh_token") or "")
        self.expires_at = int(data.get("expires_at") or 0)
        self.realm = str(data.get("realm") or "PoE2")
        self.source = str(data.get("source") or "")
        self.updated_at = float(data.get("updated_at") or 0.0)

    def save(self) -> None:
        with self._lock:
            self._save_unlocked()

    def _save_unlocked(self) -> None:
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        tmp = TOKEN_FILE.with_suffix(".json.tmp")
        tmp.write_text(
            json.dumps(
                {
                    "access_token": self.access_token,
                    "refresh_token": self.refresh_token,
                    "expires_at": self.expires_at,
                    "realm": self.realm,
                    "source": self.source,
                    "updated_at": time.time(),
                },
                indent=2,
            ),
            encoding="utf-8",
        )
        os.replace(tmp, TOKEN_FILE)

    def clear(self) -> None:
        with self._lock:
            self.access_token = ""
            self.refresh_token = ""
            self.expires_at = 0
            self.source = ""
            if TOKEN_FILE.exists():
                TOKEN_FILE.unlink()

    def usable(self) -> bool:
        with self._lock:
            return bool(self.refresh_token)

    def adopt(self, accounts: dict[str, Any]) -> None:
        """Replace the stored tokens with freshly adopted ones (PoB2's Settings.xml) and save."""
        with self._lock:
            self.access_token = str(accounts.get("access_token") or "")
            self.refresh_token = str(accounts.get("refresh_token") or "")
            self.expires_at = int(accounts.get("expires_at") or 0)
            self.realm = str(accounts.get("realm") or "PoE2")
            self.source = "pob2-settings"
            self.updated_at = time.time()
            self._save_unlocked()


def _settings_candidates() -> list[Path]:
    """Where a PoB2 install keeps its Settings.xml: the install itself (portable) or %APPDATA%."""
    candidates: list[Path] = []
    install = find_pob2_install()
    if install:
        candidates.append(Path(install) / "Settings.xml")
    if os.name == "nt":
        candidates.append(Path(os.environ.get("APPDATA", "")) / "Path of Building" / "Settings.xml")
    else:
        candidates.append(Path.home() / ".config" / "Path of Building" / "Settings.xml")
    return [p for p in candidates if p.exists()]


def _read_pob2_accounts(path: Path) -> dict[str, Any] | None:
    """The ``<Accounts .../>`` node of a PoB2 Settings.xml, or None when it holds no tokens.

    Read-only: the user's PoB2 files are never written by this module.
    """
    try:
        text = path.read_text(encoding="utf-8-sig", errors="replace")
        root = ET.fromstring(text)
    except (OSError, ET.ParseError):
        return None
    node = root.find("Accounts")
    if node is None:
        return None
    refresh = str(node.attrib.get("lastRefreshToken") or "")
    token = str(node.attrib.get("lastToken") or "")
    expiry = 0
    try:
        expiry = int(node.attrib.get("tokenExpiry") or 0)
    except ValueError:
        pass
    if not refresh:
        return None
    return {
        "access_token": token,
        "refresh_token": refresh,
        "expires_at": expiry,
        "realm": str(node.attrib.get("lastRealm") or "PoE2"),
        "modified_ts": path.stat().st_mtime,
    }


def bootstrap_from_pob2(store: TokenStore) -> bool:
    """Adopt the tokens of an already signed-in PoB2 install, when the assistant has none usable.

    Returns True when the store now holds adopted tokens. PoB2's Settings.xml is only read.
    """
    if store.usable():
        return False
    for path in _settings_candidates():
        accounts = _read_pob2_accounts(path)
        if accounts is None:
            continue
        # A PoB2 token only helps while its refresh token is still alive: adopt when the stored
        # expiry is in the future, or when it is unknown (older PoB2 builds left it empty).
        if accounts["expires_at"] and accounts["expires_at"] <= time.time():
            continue
        store.access_token = accounts["access_token"]
        store.refresh_token = accounts["refresh_token"]
        store.expires_at = accounts["expires_at"]
        store.realm = accounts["realm"]
        store.source = "pob2-settings"
        store.save()
        return True
    return False


def rebootstrap_from_pob2(store: TokenStore) -> bool:
    """Re-adopt an installed PoB2's tokens even when the assistant is already signed in.

    Only when PoB2's Settings.xml was written **after** the assistant last saved tokens: that is
    the case where Path of Building refreshed or replaced the login after the assistant did (the
    user signed in there again, or PoB2 auto-refreshed it), so its copy is the newer, live one —
    the recovery path when the assistant's own refresh token has been used up. PoB2's files are
    only read.
    """
    best: dict[str, Any] | None = None
    for path in _settings_candidates():
        accounts = _read_pob2_accounts(path)
        if accounts is None:
            continue
        # A PoB2 token only helps while its refresh token is still alive.
        if accounts["expires_at"] and accounts["expires_at"] <= time.time():
            continue
        if best is None or accounts["modified_ts"] > best["modified_ts"]:
            best = accounts
    if best is None or best["modified_ts"] <= store.updated_at:
        return False  # the assistant's own copy is newer than anything PoB2 saved
    store.adopt(best)
    logger.info("Re-adopted newer Path of Building tokens for the account")
    return True


def _pkce_challenge(verifier: str) -> str:
    digest = hashlib.sha256(verifier.encode("ascii")).digest()
    return base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")


class _RedirectServer(ThreadingHTTPServer):
    """Redirect server that never steals an already-bound port (Windows SO_REUSEADDR)."""

    allow_reuse_address = False

    def __init__(self, server_address: tuple[str, int], handler_class: type[BaseHTTPRequestHandler]) -> None:
        super().__init__(server_address, handler_class)
        self.code_queue: "queue.Queue[tuple[str, str]]" = queue.Queue()
        self.got_code: threading.Event = threading.Event()


class _RedirectHandler(BaseHTTPRequestHandler):
    """The local redirect server: PoB2's LaunchServer.lua answers GGG here with the code."""

    def do_GET(self) -> None:  # noqa: N802
        from urllib.parse import parse_qs, urlparse

        parsed = urlparse(self.path)
        params = parse_qs(parsed.query)
        code = (params.get("code") or [""])[0]
        state = (params.get("state") or [""])[0]
        if code and state:
            self.server.code_queue.put((code, state))  # type: ignore[attr-defined]
            self.server.got_code.set()  # type: ignore[attr-defined]
            body = (
                "<!DOCTYPE html><html><head><meta charset='utf-8'><title>Path of Assistant</title></head>"
                "<body style='font-family:Arial;background:#121212;color:#fff;display:flex;"
                "justify-content:center;align-items:center;height:100vh'><div><h2>Sign-in complete</h2>"
                "<p>You can close this page. Path of Assistant is signed in.</p></div></body></html>"
            )
        else:
            body = "<!DOCTYPE html><html><body><h2>Sign-in failed: no code received</h2></body></html>"
        self.send_response(200 if code else 400)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(body.encode("utf-8"))))
        self.end_headers()
        self.wfile.write(body.encode("utf-8"))

    def log_message(self, *args: Any) -> None:  # keep the server quiet
        return


@dataclass
class LoginFlow:
    """One in-flight PKCE sign-in: the redirect server, the verifier and where the tokens land."""

    verifier: str
    state: str
    port: int
    redirect_uri: str
    authorize_url: str
    server: _RedirectServer | None = None
    thread: threading.Thread | None = None
    started_at: float = 0.0

    def close(self) -> None:
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.server = None


class PoeAccount:
    """The account: sign-in, token refresh, and the character API — all through PoB2's own scheme."""

    def __init__(self) -> None:
        self._store = TokenStore()
        self._store.load()
        self._lock = threading.Lock()
        self._client = httpx.Client(timeout=20.0, headers={"User-Agent": "PathOfAssistant/1.15.5"})
        self._flow: LoginFlow | None = None
        self._last_login_error: str | None = None
        self._last_call: dict[str, float] = {}
        self._rate_limited_until: dict[str, float] = {}
        self._characters_cache: tuple[float, list[dict[str, Any]]] | None = None
        self._refresh_failures = 0

    # -- status ---------------------------------------------------------------

    def status(self) -> dict[str, Any]:
        flow_running = bool(self._flow and self._flow.thread and self._flow.thread.is_alive())
        return {
            "logged_in": self._store.usable(),
            "source": self._store.source,
            "realm": self._store.realm,
            "expires_at": self._store.expires_at,
            "adopted_from_pob2": self._store.source == "pob2-settings",
            "login_started": flow_running,
            "login_error": self._last_login_error,
        }

    def bootstrap(self) -> bool:
        """Adopt an installed PoB2's tokens when the assistant has none (called at startup)."""
        with self._lock:
            return bootstrap_from_pob2(self._store)

    def logout(self) -> None:
        with self._lock:
            if self._flow:
                self._flow.close()
                self._flow = None
            self._last_login_error = None
            self._store.clear()
            self._refresh_failures = 0
            self._rate_limited_until.clear()
            self._characters_cache = None
            try:
                if CHARACTERS_CACHE_FILE.exists():
                    CHARACTERS_CACHE_FILE.unlink()
            except OSError:
                pass

    # -- sign-in ----------------------------------------------------------------

    def start_login(self) -> str:
        """Start a PKCE sign-in and return the authorize URL to open (PoB2 opens it the same way)."""
        with self._lock:
            if self._flow and self._flow.thread and self._flow.thread.is_alive():
                return self._flow.authorize_url  # one flow at a time; hand back its URL
            if self._flow:
                self._flow.close()
                self._flow = None
            self._last_login_error = None
            verifier = secrets.token_urlsafe(32)  # 43 chars, all unreserved — a valid PKCE verifier
            state = secrets.token_hex(8)  # the 16-hex state PoB2 uses
            challenge = _pkce_challenge(verifier)

            server: _RedirectServer | None = None
            port = 0
            for candidate in _REDIRECT_PORTS:
                try:
                    server = _RedirectServer(("127.0.0.1", candidate), _RedirectHandler)
                    port = candidate
                    break
                except OSError:
                    server = None
            if server is None:
                server = _RedirectServer(("127.0.0.1", 0), _RedirectHandler)
                port = server.server_address[1]

            redirect_uri = f"http://localhost:{port}"
            # The exact URL shape PoB2 builds (Classes/PoEAPI.lua FetchAuthToken + LaunchServer.lua).
            # PoB2 joins the scopes with a literal %20 and leaves the colons; keep that exact shape.
            authorize_url = (
                f"{AUTHORIZE_URL}?client_id={CLIENT_ID}&response_type=code"
                f"&scope={'%20'.join(SCOPES)}"
                f"&state={state}&code_challenge={challenge}&code_challenge_method=S256"
                f"&redirect_uri={redirect_uri}"
            )

            flow = LoginFlow(
                verifier=verifier,
                state=state,
                port=port,
                redirect_uri=redirect_uri,
                authorize_url=authorize_url,
                server=server,
                started_at=time.time(),
            )
            flow.thread = threading.Thread(
                target=self._wait_and_exchange, args=(flow,), daemon=True, name="poe-login"
            )
            self._flow = flow
            threading.Thread(target=server.serve_forever, daemon=True).start()
            flow.thread.start()
            return authorize_url

    def _wait_and_exchange(self, flow: LoginFlow) -> None:
        """Wait for the redirect, trade the code for tokens (the authorization_code grant), save them."""
        try:
            server = flow.server
            if server is None:
                return
            ok = server.got_code.wait(timeout=_LOGIN_TIMEOUT_S)
            if not ok:
                logger.warning("PoE OAuth sign-in timed out waiting for browser redirect")
                with self._lock:
                    self._last_login_error = "Sign-in timed out. Try signing in again."
                return
            code, state = server.code_queue.get()
            if state != flow.state:
                logger.warning("PoE OAuth sign-in failed: state mismatch")
                with self._lock:
                    self._last_login_error = "Sign-in verification failed (state mismatch)."
                return
            form = {
                "client_id": CLIENT_ID,
                "grant_type": "authorization_code",
                "code": code,
                "redirect_uri": flow.redirect_uri,
                "scope": " ".join(SCOPES),
                "code_verifier": flow.verifier,
            }
            try:
                resp = self._client.post(TOKEN_URL, data=form)
                resp.raise_for_status()
                data = resp.json()
            except httpx.HTTPStatusError as exc:
                logger.warning(
                    "PoE OAuth token exchange rejected with HTTP %s: %s",
                    exc.response.status_code,
                    exc.response.text[:200],
                )
                with self._lock:
                    self._last_login_error = (
                        f"Path of Exile rejected the sign-in (HTTP {exc.response.status_code})."
                    )
                return
            except (httpx.HTTPError, ValueError) as exc:
                logger.warning("PoE OAuth token exchange failed: %s", exc)
                with self._lock:
                    self._last_login_error = f"Sign-in failed while contacting Path of Exile: {exc}"
                return
            access = str(data.get("access_token") or "")
            refresh = str(data.get("refresh_token") or "")
            if not access or not refresh:
                logger.warning("PoE OAuth token response missing access or refresh token")
                with self._lock:
                    self._last_login_error = "Path of Exile did not return valid sign-in tokens."
                return
            with self._lock:
                self._store.access_token = access
                self._store.refresh_token = refresh
                self._store.expires_at = int(time.time() + int(data.get("expires_in") or 0))
                self._store.realm = "PoE2"
                self._store.source = "oauth-login"
                self._store.save()
                self._refresh_failures = 0
                self._last_login_error = None
        finally:
            flow.close()
            with self._lock:
                if self._flow is flow:
                    self._flow = None

    # -- tokens ------------------------------------------------------------------

    def _refresh(self) -> bool:
        """The refresh_token grant, exactly PoB2's ValidateAuth: new access token and expiry.

        Callers may hold ``self._lock``: the token store has its own lock for its fields, so
        updating it here is safe either way.
        """
        if not self._store.refresh_token:
            return False
        form = {"client_id": CLIENT_ID, "grant_type": "refresh_token", "refresh_token": self._store.refresh_token}
        try:
            resp = self._client.post(TOKEN_URL, data=form)
            resp.raise_for_status()
            data = resp.json()
        except (httpx.HTTPError, ValueError):
            return False
        access = str(data.get("access_token") or "")
        if not access:
            return False
        self._store.access_token = access
        # GGG rotates refresh tokens: keep the new one, or PoB2's adopted copy would be stale.
        self._store.refresh_token = str(data.get("refresh_token") or self._store.refresh_token)
        self._store.expires_at = int(time.time() + int(data.get("expires_in") or 0))
        self._store.save()
        logger.info("Refreshed the Path of Exile account token")
        return True

    def _ensure_token(self) -> bool:
        """A usable access token, refreshed when expired; re-adopts PoB2's tokens after failures."""
        with self._lock:
            if self._store.access_token and self._store.expires_at > time.time() + 30:
                return True
            if self._refresh():
                self._refresh_failures = 0
                return True
            self._refresh_failures += 1
            # The refresh token may have been used up (PoB2 rotates them too): when PoB2 saved
            # newer tokens in its Settings.xml, adopt those and try again — no user login needed.
            if rebootstrap_from_pob2(self._store) and self._refresh():
                self._refresh_failures = 0
                return True
            return False

    def keep_alive(self) -> bool:
        """Keep the login warm so the account stays signed in.

        Called from the character watch loop every minute: refreshes the access token while it is
        still valid (an hour before it can expire), so no sync ever waits on a 401. When the
        refresh token is dead, :meth:`rebootstrap` already offered PoB2's newer tokens inside
        :meth:`_ensure_token`.
        """
        if not self._store.usable():
            return False
        with self._lock:
            expires_at = self._store.expires_at
            updated_at = self._store.updated_at
        if expires_at:
            if expires_at - time.time() > _KEEP_ALIVE_MARGIN_S:
                return True  # plenty of life left
        elif time.time() - updated_at < _UNKNOWN_EXPIRY_GAP_S:
            return True  # expiry unknown and refreshed recently: do not churn the token
        return self._ensure_token()

    def rebootstrap(self) -> bool:
        """Adopt PoB2's tokens when it saved newer ones than the assistant holds (or has none)."""
        with self._lock:
            return rebootstrap_from_pob2(self._store)

    # -- character API -------------------------------------------------------------

    def is_rate_limited(self, policy: str = "character-list") -> bool:
        return time.time() < self._rate_limited_until.get(policy, 0.0)

    def _read_characters_disk_cache(self) -> list[dict[str, Any]] | None:
        try:
            data = json.loads(CHARACTERS_CACHE_FILE.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return None
        chars = data.get("characters") if isinstance(data, dict) else None
        return chars if isinstance(chars, list) else None

    def _write_characters_disk_cache(self, chars: list[dict[str, Any]]) -> None:
        try:
            DATA_DIR.mkdir(parents=True, exist_ok=True)
            tmp = CHARACTERS_CACHE_FILE.with_suffix(".json.tmp")
            tmp.write_text(
                json.dumps({"updated_at": time.time(), "characters": chars}, ensure_ascii=False),
                encoding="utf-8",
            )
            os.replace(tmp, CHARACTERS_CACHE_FILE)
        except OSError:
            pass

    def _throttle(self, policy: str, min_gap: float) -> None:
        last = self._last_call.get(policy, 0.0)
        wait = min_gap - (time.time() - last)
        if wait > 0:
            time.sleep(wait)
        self._last_call[policy] = time.time()

    def _get(self, endpoint: str, policy: str, min_gap: float) -> Any:
        """GET from api.pathofexile.com with the account token, respecting 429 cooldowns."""
        until = self._rate_limited_until.get(policy, 0.0)
        remaining = until - time.time()
        if remaining > 0:
            raise RuntimeError(
                f"The Path of Exile character API is rate-limiting; try again in {int(remaining) + 1}s."
            )
        self._throttle(policy, min_gap)
        if not self._ensure_token():
            raise RuntimeError("Not signed in to a Path of Exile account. Sign in from the account panel.")
        headers = {"Authorization": f"Bearer {self._store.access_token}", "User-Agent": "PathOfAssistant/1.0"}
        for attempt in (0, 1):
            try:
                resp = self._client.get(API_BASE + endpoint, headers=headers)
            except httpx.HTTPError as exc:
                raise RuntimeError(f"Could not reach the Path of Exile API: {exc}") from exc
            if resp.status_code == 401 and attempt == 0 and (self._refresh() or self._ensure_token()):
                # Refreshed, or re-adopted PoB2's newer tokens: retry once with the new bearer.
                headers["Authorization"] = f"Bearer {self._store.access_token}"
                continue
            if resp.status_code == 429:
                retry_after = resp.headers.get("Retry-After", "")
                try:
                    wait = max(_MIN_429_COOLDOWN_S, min(float(retry_after), _MAX_429_COOLDOWN_S))
                except ValueError:
                    wait = _DEFAULT_429_COOLDOWN_S
                self._rate_limited_until[policy] = time.time() + wait
                raise RuntimeError(
                    f"The Path of Exile character API is rate-limiting; try again in {int(wait)}s."
                )
            if resp.status_code >= 400:
                raise RuntimeError(f"The Path of Exile API answered {resp.status_code}: {resp.text[:200]}")
            self._rate_limited_until.pop(policy, None)
            return resp.json()
        raise RuntimeError("The Path of Exile API rejected the account token.")

    def characters(self, force: bool = False) -> list[dict[str, Any]]:
        """The account's PoE 2 characters, cached for 2 minutes with stale fallback on 429."""
        if not force and self._characters_cache:
            ts, cached = self._characters_cache
            if (time.time() - ts) < _CHARACTERS_CACHE_TTL_S:
                return list(cached)

        try:
            data = self._get(CHARACTER_PATH, "character-list", _MIN_GAP_LIST_S)
        except RuntimeError:
            if self._characters_cache:
                return list(self._characters_cache[1])
            disk = self._read_characters_disk_cache()
            if disk is not None:
                self._characters_cache = (0.0, disk)
                return list(disk)
            raise

        # The API answers {"characters": [...]} (PoB2 reads charList.characters); a bare list also fits.
        if isinstance(data, dict):
            raw_chars = data.get("characters")
            chars = raw_chars if isinstance(raw_chars, list) else []
        elif isinstance(data, list):
            chars = data
        else:
            chars = []
        self._characters_cache = (time.time(), chars)
        self._write_characters_disk_cache(chars)
        return list(chars)

    def fetch_character(self, name: str) -> dict[str, Any]:
        """One character's full data (PoB2's DownloadCharacter): ``{"character": {...}}``."""
        data = self._get(f"{CHARACTER_PATH}/{quote(name, safe='')}", "character-fetch", _MIN_GAP_CHARACTER_S)
        if not isinstance(data, dict) or not isinstance(data.get("character"), dict):
            raise ValueError(f"Character '{name}' could not be read from the API response.")
        return data

    def close(self) -> None:
        if self._flow:
            self._flow.close()
        self._client.close()


poe_account = PoeAccount()


def character_response_hash(response: dict[str, Any]) -> str:
    """A stable hash of a character's API response, for change detection between syncs."""
    canonical = json.dumps(response, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()