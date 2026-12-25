import gzip
import http.client
import json
import threading
from collections.abc import Iterator
from http import HTTPStatus
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from loupe.account import MIN_PASSWORD_LENGTH, AccountError, SignedIn, Usage
from loupe.hosted import (
    COOKIE_NAME,
    GIB,
    SIGN_IN_ATTEMPTS,
    HostedConfig,
    SessionGate,
    SharedEncoder,
    SpaceGuard,
    Tenants,
    account_key,
    build_service,
    handler_for_service,
)
from tests.test_sorting import CONFIG

PUBLIC_HOST = "loupe-web.test"
ORIGIN = f"https://{PUBLIC_HOST}"
PASSWORD = "synthetic-password"  # noqa: S105 - test value


class FakeAccounts:
    """Stands in for the Loupe server. Tokens map to account emails."""

    def __init__(self) -> None:
        self.tokens: dict[str, str] = {}
        self.usage_calls = 0
        self.signed_out: list[str] = []
        self.client_ips: list[str | None] = []

    def sign_in(self, email: str, password: str, client_ip: str | None = None) -> SignedIn:
        self.client_ips.append(client_ip)
        if password != PASSWORD:
            raise AccountError("Wrong email or password", 401)
        token = f"token-{len(self.tokens)}"
        self.tokens[token] = email
        return SignedIn(token=token, email=email)

    def create_account(self, email: str, password: str, client_ip: str | None = None) -> SignedIn:
        self.client_ips.append(client_ip)
        if len(password) < MIN_PASSWORD_LENGTH:
            raise AccountError(f"Use at least {MIN_PASSWORD_LENGTH} characters")
        if email.startswith("stranger@"):
            raise AccountError("Sign-up is closed for this email", 403)
        if email in self.tokens.values():
            raise AccountError("Account exists", 409)
        token = f"token-{len(self.tokens)}"
        self.tokens[token] = email
        return SignedIn(token=token, email=email)

    def sign_out(self, token: str) -> None:
        self.signed_out.append(token)
        self.tokens.pop(token, None)

    def sign_out_everywhere(self, token: str, client_ip: str | None = None) -> None:
        email = self.tokens.get(token)
        if email is None:
            raise AccountError("Sign in again", 401)
        for other in [key for key, value in self.tokens.items() if value == email]:
            del self.tokens[other]

    def delete_account(self, token: str, password: str, client_ip: str | None = None) -> None:
        if password != PASSWORD:
            raise AccountError("Wrong password", 403)
        self.sign_out_everywhere(token)

    def usage(self, token: str) -> Usage:
        self.usage_calls += 1
        email = self.tokens.get(token)
        if email is None:
            raise AccountError("Sign in again", 401)
        return Usage(email=email, month="2026-11", used=0, cap=100)


@pytest.fixture
def hosted(tmp_path: Path) -> Iterator[tuple[int, FakeAccounts, Path]]:
    accounts = FakeAccounts()
    config = HostedConfig(
        root=tmp_path, server_url="https://server.test", public_host=PUBLIC_HOST, port=8080
    )
    service = build_service(config, SharedEncoder(lambda: None), accounts)  # type: ignore[arg-type]
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for_service(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server.server_address[1], accounts, tmp_path
    finally:
        server.shutdown()
        server.server_close()


def _call(
    port: int,
    method: str,
    path: str,
    body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict[str, str], bytes]:
    connection = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        connection.request(
            method, path, body=body, headers={"Host": PUBLIC_HOST, **(headers or {})}
        )
        response = connection.getresponse()
        return response.status, dict(response.getheaders()), response.read()
    finally:
        connection.close()


def _sign_in(port: int, email: str = "owner@example.com", password: str = PASSWORD):
    body = json.dumps({"email": email, "password": password}).encode()
    headers = {"Content-Type": "application/json", "Origin": ORIGIN}
    return _call(port, "POST", "/auth/sign-in", body, headers)


def _cookie(headers: dict[str, str]) -> str:
    value = headers["Set-Cookie"].split(";")[0]
    assert value.startswith(f"{COOKIE_NAME}=")
    return value


def test_root_without_session_redirects_to_login(hosted) -> None:
    port, _, _ = hosted
    status, headers, _ = _call(port, "GET", "/")
    assert status == HTTPStatus.SEE_OTHER
    assert headers["Location"] == "/login"
    status, _, body = _call(port, "GET", "/login")
    assert status == HTTPStatus.OK
    assert b"Sign In" in body


def test_api_without_session_is_401(hosted) -> None:
    port, _, _ = hosted
    status, _, _ = _call(port, "GET", "/api/setup")
    assert status == HTTPStatus.UNAUTHORIZED


def test_wrong_host_is_refused(hosted) -> None:
    port, _, _ = hosted
    status, _, _ = _call(port, "GET", "/login", headers={"Host": "evil.test"})
    assert status == HTTPStatus.FORBIDDEN


def test_sign_in_sets_a_locked_down_cookie(hosted) -> None:
    port, _, _ = hosted
    status, headers, _ = _sign_in(port)
    assert status == HTTPStatus.OK
    cookie = headers["Set-Cookie"]
    for attribute in ("HttpOnly", "Secure", "SameSite=Lax", "Path=/"):
        assert attribute in cookie
    assert "Strict-Transport-Security" in headers


def _create(port: int, email: str, password: str, origin: str = ORIGIN):
    body = json.dumps({"email": email, "password": password}).encode()
    headers = {"Content-Type": "application/json", "Origin": origin}
    return _call(port, "POST", "/auth/create-account", body, headers)


def test_create_account_signs_the_browser_in(hosted) -> None:
    port, _, _ = hosted
    status, headers, _ = _create(port, "new@example.com", PASSWORD)
    assert status == HTTPStatus.OK
    status, _, body = _call(port, "GET", "/api/setup", headers={"Cookie": _cookie(headers)})
    assert status == HTTPStatus.OK
    assert json.loads(body)["account"]["email"] == "new@example.com"


def test_create_account_rejects_a_taken_email(hosted) -> None:
    port, _, _ = hosted
    _create(port, "new@example.com", PASSWORD)
    status, headers, body = _create(port, "new@example.com", PASSWORD)
    assert status == HTTPStatus.CONFLICT
    assert "Set-Cookie" not in headers
    assert json.loads(body)["error"] == "Account exists"


def test_create_account_passes_a_closed_sign_up_through(hosted) -> None:
    port, _, _ = hosted
    status, headers, body = _create(port, "stranger@example.com", PASSWORD)
    assert status == HTTPStatus.FORBIDDEN
    assert "Set-Cookie" not in headers
    assert json.loads(body)["error"] == "Sign-up is closed for this email"


def test_create_account_rejects_a_short_password(hosted) -> None:
    port, _, _ = hosted
    status, _, body = _create(port, "new@example.com", "short")
    assert status == HTTPStatus.BAD_REQUEST
    assert str(MIN_PASSWORD_LENGTH) in json.loads(body)["error"]


def test_create_account_needs_the_site_origin(hosted) -> None:
    port, _, _ = hosted
    status, _, _ = _create(port, "new@example.com", PASSWORD, origin="https://evil.test")
    assert status == HTTPStatus.FORBIDDEN


def test_sign_in_needs_the_site_origin(hosted) -> None:
    port, _, _ = hosted
    body = json.dumps({"email": "owner@example.com", "password": PASSWORD}).encode()
    headers = {"Content-Type": "application/json", "Origin": "https://evil.test"}
    status, _, _ = _call(port, "POST", "/auth/sign-in", body, headers)
    assert status == HTTPStatus.FORBIDDEN


def test_wrong_password_is_401(hosted) -> None:
    port, _, _ = hosted
    status, headers, _ = _sign_in(port, password="wrong")  # noqa: S106 - test value
    assert status == HTTPStatus.UNAUTHORIZED
    assert "Set-Cookie" not in headers


def test_sign_in_is_rate_limited_per_address(hosted) -> None:
    port, _, _ = hosted
    for _ in range(SIGN_IN_ATTEMPTS):
        _sign_in(port, password="wrong")  # noqa: S106 - test value
    status, _, _ = _sign_in(port)
    assert status == HTTPStatus.TOO_MANY_REQUESTS


def test_signed_in_browser_gets_its_own_account(hosted) -> None:
    port, _, root = hosted
    _, headers, _ = _sign_in(port)
    status, _, body = _call(port, "GET", "/api/setup", headers={"Cookie": _cookie(headers)})
    assert status == HTTPStatus.OK
    setup = json.loads(body)
    assert setup["mode"] == "hosted"
    assert setup["account"]["email"] == "owner@example.com"
    status, _, page = _call(port, "GET", "/", headers={"Cookie": _cookie(headers)})
    assert status == HTTPStatus.OK
    assert b"loupe-token" in page
    assert (root / "accounts" / account_key("owner@example.com")).is_dir()


def test_expired_cookie_on_root_clears_it(hosted) -> None:
    port, _, _ = hosted
    status, headers, _ = _call(port, "GET", "/", headers={"Cookie": f"{COOKIE_NAME}=stale"})
    assert status == HTTPStatus.SEE_OTHER
    assert headers["Location"] == "/login"
    assert "Max-Age=0" in headers["Set-Cookie"]


def test_app_posts_still_need_the_page_token(hosted) -> None:
    port, _, _ = hosted
    _, headers, _ = _sign_in(port)
    request = {"Cookie": _cookie(headers), "Content-Type": "application/json", "Origin": ORIGIN}
    status, _, _ = _call(port, "POST", "/api/library/sort", b"{}", request)
    assert status == HTTPStatus.FORBIDDEN


def test_album_writes_are_refused_on_the_web(hosted) -> None:
    port, _, _ = hosted
    _, headers, _ = _sign_in(port)
    cookie = _cookie(headers)
    _, _, page = _call(port, "GET", "/", headers={"Cookie": cookie})
    token = page.split(b'name="loupe-token" content="')[1].split(b'"')[0].decode()
    request = {
        "Cookie": cookie,
        "Content-Type": "application/json",
        "Origin": ORIGIN,
        "X-Loupe-Token": token,
    }
    status, _, _ = _call(port, "POST", "/api/library/albums", b"{}", request)
    assert status == HTTPStatus.NOT_FOUND


def test_sign_out_revokes_and_clears(hosted) -> None:
    port, accounts, _ = hosted
    _, headers, _ = _sign_in(port)
    cookie = _cookie(headers)
    request = {"Cookie": cookie, "Content-Type": "application/json", "Origin": ORIGIN}
    status, reply, _ = _call(port, "POST", "/auth/sign-out", b"{}", request)
    assert status == HTTPStatus.OK
    assert "Max-Age=0" in reply["Set-Cookie"]
    assert accounts.signed_out == [cookie.split("=", 1)[1]]
    status, _, _ = _call(port, "GET", "/api/setup", headers={"Cookie": cookie})
    assert status == HTTPStatus.UNAUTHORIZED


def test_sync_needs_a_bearer_token(hosted) -> None:
    port, _, _ = hosted
    status, _, _ = _call(port, "GET", "/sync/v1/previews/missing")
    assert status == HTTPStatus.UNAUTHORIZED
    _, headers, _ = _sign_in(port)
    status, _, _ = _call(
        port, "GET", "/sync/v1/previews/missing", headers={"Cookie": _cookie(headers)}
    )
    assert status == HTTPStatus.UNAUTHORIZED


def test_sync_config_lands_in_the_account_folder(hosted) -> None:
    port, accounts, root = hosted
    _sign_in(port)
    token = next(iter(accounts.tokens))
    body = json.dumps({"brand": None, "pillars": CONFIG.model_dump(mode="json")}).encode()
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    status, _, reply = _call(port, "PUT", "/sync/v1/config", body, headers)
    assert status == HTTPStatus.OK, reply
    config_dir = root / "accounts" / account_key("owner@example.com") / "config"
    assert (config_dir / "pillars.json").is_file()


def test_sync_refuses_previews_for_unknown_items(hosted) -> None:
    port, accounts, _ = hosted
    _sign_in(port)
    token = next(iter(accounts.tokens))
    uuid = "00000000-0000-4000-8000-000000000001"
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "image/jpeg"}
    status, _, _ = _call(port, "PUT", f"/sync/v1/previews/{uuid}", b"\xff\xd8", headers)
    assert status == HTTPStatus.BAD_REQUEST


def test_sync_index_must_be_gzip(hosted) -> None:
    port, accounts, _ = hosted
    _sign_in(port)
    token = next(iter(accounts.tokens))
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/gzip"}
    status, _, _ = _call(port, "PUT", "/sync/v1/index", b"not gzip", headers)
    assert status == HTTPStatus.BAD_REQUEST


def test_gate_caches_by_token() -> None:
    accounts = FakeAccounts()
    accounts.tokens["abc"] = "owner@example.com"
    gate = SessionGate(accounts)  # type: ignore[arg-type]
    assert gate.email("abc") == "owner@example.com"
    assert gate.email("abc") == "owner@example.com"
    assert accounts.usage_calls == 1
    assert gate.email("missing") is None


def test_gate_entry_expires() -> None:
    now = [0.0]
    accounts = FakeAccounts()
    accounts.tokens["abc"] = "owner@example.com"
    gate = SessionGate(accounts, clock=lambda: now[0])  # type: ignore[arg-type]
    gate.email("abc")
    now[0] = 120.0
    accounts.tokens.clear()
    assert gate.email("abc") is None


def test_accounts_get_separate_folders(tmp_path: Path) -> None:
    tenants = Tenants(tmp_path, "https://server.test", SharedEncoder(lambda: None))
    first = tenants.get("One@Example.com")
    second = tenants.get("two@example.com")
    assert first.root != second.root
    assert tenants.get("one@example.com") is first
    assert "example" not in first.root.name


def _phone_items(*uuids: str) -> bytes:
    items = [{"uuid": uuid, "media_type": "photo", "albums": ["CC Travel"]} for uuid in uuids]
    return gzip.compress(json.dumps({"items": items}).encode())


def test_phone_items_build_the_account_library(hosted) -> None:
    port, accounts, root = hosted
    _sign_in(port)
    token = next(iter(accounts.tokens))
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/gzip"}
    uuid = "00000000-0000-4000-8000-000000000001"
    status, _, reply = _call(port, "PUT", "/sync/v1/items", _phone_items(uuid), headers)
    assert status == HTTPStatus.OK, reply
    assert json.loads(reply) == {"items": 1}
    status, _, reply = _call(port, "GET", "/sync/v1/previews/missing", headers=headers)
    assert json.loads(reply) == {"missing": [uuid]}
    status, _, reply = _call(port, "GET", "/sync/v1/sort", headers=headers)
    assert status == HTTPStatus.OK
    assert json.loads(reply)["items"] == 1


def test_phone_items_must_be_valid(hosted) -> None:
    port, accounts, _ = hosted
    _sign_in(port)
    token = next(iter(accounts.tokens))
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/gzip"}
    body = gzip.compress(b'{"items": [{"uuid": "nope", "media_type": "photo"}]}')
    status, _, _ = _call(port, "PUT", "/sync/v1/items", body, headers)
    assert status == HTTPStatus.BAD_REQUEST


def _form(cookie: str) -> dict[str, str]:
    return {"Cookie": cookie, "Content-Type": "application/json", "Origin": ORIGIN}


def test_sign_in_passes_the_browser_address_to_the_server(hosted) -> None:
    port, accounts, _ = hosted
    _call(
        port,
        "POST",
        "/auth/sign-in",
        json.dumps({"email": "owner@example.com", "password": PASSWORD}).encode(),
        {"Content-Type": "application/json", "Origin": ORIGIN, "X-Forwarded-For": "203.0.113.9"},
    )
    assert accounts.client_ips == ["203.0.113.9"]


def test_sign_out_everywhere_ends_every_session(hosted) -> None:
    port, _, _ = hosted
    first = _cookie(_sign_in(port)[1])
    second = _cookie(_sign_in(port)[1])
    assert _call(port, "GET", "/api/setup", headers={"Cookie": second})[0] == HTTPStatus.OK
    status, reply, _ = _call(port, "POST", "/auth/sign-out-everywhere", b"{}", _form(first))
    assert status == HTTPStatus.OK
    assert "Max-Age=0" in reply["Set-Cookie"]
    for cookie in (first, second):
        assert _call(port, "GET", "/api/setup", headers={"Cookie": cookie})[0] == HTTPStatus.UNAUTHORIZED


def test_delete_account_needs_the_password_and_removes_the_folder(hosted) -> None:
    port, accounts, root = hosted
    cookie = _cookie(_sign_in(port)[1])
    token = next(iter(accounts.tokens))
    body = json.dumps({"brand": None, "pillars": CONFIG.model_dump(mode="json")}).encode()
    sync = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    assert _call(port, "PUT", "/sync/v1/config", body, sync)[0] == HTTPStatus.OK
    folder = root / "accounts" / account_key("owner@example.com")
    assert folder.is_dir()

    wrong = json.dumps({"password": "not the password"}).encode()
    status, _, reply = _call(port, "POST", "/auth/delete-account", wrong, _form(cookie))
    assert status == HTTPStatus.FORBIDDEN
    assert json.loads(reply)["error"] == "Wrong password"
    assert folder.is_dir()

    right = json.dumps({"password": PASSWORD}).encode()
    status, reply, _ = _call(port, "POST", "/auth/delete-account", right, _form(cookie))
    assert status == HTTPStatus.OK
    assert "Max-Age=0" in reply["Set-Cookie"]
    assert not folder.exists()
    assert _call(port, "GET", "/api/setup", headers={"Cookie": cookie})[0] == HTTPStatus.UNAUTHORIZED


def test_delete_account_needs_the_site_origin(hosted) -> None:
    port, _, root = hosted
    cookie = _cookie(_sign_in(port)[1])
    headers = {**_form(cookie), "Origin": "https://evil.test"}
    body = json.dumps({"password": PASSWORD}).encode()
    assert _call(port, "POST", "/auth/delete-account", body, headers)[0] == HTTPStatus.FORBIDDEN


def test_gate_forgets_every_session_of_an_account() -> None:
    accounts = FakeAccounts()
    accounts.tokens.update({"a": "owner@example.com", "b": "owner@example.com", "c": "x@example.com"})
    gate = SessionGate(accounts)  # type: ignore[arg-type]
    for token in ("a", "b", "c"):
        gate.email(token)
    accounts.tokens.pop("a")
    accounts.tokens.pop("b")
    gate.forget_email("owner@example.com")
    assert gate.email("a") is None
    assert gate.email("b") is None
    assert gate.email("c") == "x@example.com"


def test_space_guard_enforces_the_account_quota(tmp_path: Path) -> None:
    folder = tmp_path / "accounts" / "one"
    folder.mkdir(parents=True)
    (folder / "preview.jpg").write_bytes(b"x" * 600)
    guard = SpaceGuard(tmp_path, quota_bytes=1000, min_free_bytes=0)
    guard.check(folder, 300)
    guard.added(folder, 300)
    with pytest.raises(Exception, match="out of space"):
        guard.check(folder, 200)


def test_space_guard_keeps_the_volume_from_filling(tmp_path: Path) -> None:
    guard = SpaceGuard(tmp_path, quota_bytes=None, min_free_bytes=10_000 * GIB)
    with pytest.raises(Exception, match="server is out of space"):
        guard.check(tmp_path, 1)


def test_sync_upload_is_refused_when_the_volume_is_nearly_full(tmp_path: Path) -> None:
    accounts = FakeAccounts()
    accounts.tokens["abc"] = "owner@example.com"
    config = HostedConfig(
        root=tmp_path,
        server_url="https://server.test",
        public_host=PUBLIC_HOST,
        port=8080,
        min_free_gb=10_000,
    )
    service = build_service(config, SharedEncoder(lambda: None), accounts)  # type: ignore[arg-type]
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_for_service(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        headers = {"Authorization": "Bearer abc", "Content-Type": "application/json"}
        status, _, _ = _call(server.server_address[1], "PUT", "/sync/v1/config", b"{}", headers)
        assert status == HTTPStatus.INSUFFICIENT_STORAGE
    finally:
        server.shutdown()
        server.server_close()


def test_proxy_key_must_be_long() -> None:
    base = {"LOUPE_SERVER_URL": "https://server.test", "LOUPE_PUBLIC_HOST": PUBLIC_HOST}
    with pytest.raises(ValueError, match="LOUPE_WEB_PROXY_KEY"):
        HostedConfig.from_env({**base, "LOUPE_WEB_PROXY_KEY": "short"})
    config = HostedConfig.from_env({**base, "LOUPE_WEB_PROXY_KEY": "k" * 40})
    assert config.proxy_key is not None
    assert "k" * 40 not in repr(config)
