"""Sanity checks that the PWA shell, manifest, icons, and SW are served properly."""
from __future__ import annotations

import json
import re
import struct

from app import main


def _png_dimensions(raw: bytes) -> tuple[int, int]:
    assert raw[:8] == b"\x89PNG\r\n\x1a\n", "not a valid PNG signature"
    assert raw[12:16] == b"IHDR", "missing PNG IHDR chunk"
    return struct.unpack(">II", raw[16:24])


def test_index_served_at_root(client) -> None:
    r = client.get("/")
    assert r.status_code == 200
    assert "<title>spend.it" in r.text
    assert "/static/manifest.webmanifest" in r.text
    assert "/static/app.js" in r.text


def test_app_js_registers_service_worker(client) -> None:
    r = client.get("/static/app.js")
    assert r.status_code == 200
    assert "navigator.serviceWorker.register" in r.text
    assert "/sw.js" in r.text


def test_service_worker_never_caches_api_or_non_static_paths(client) -> None:
    sw = client.get("/sw.js").text
    assert 'url.pathname.startsWith("/api/")' in sw
    assert '!url.pathname.startsWith("/static/")' in sw
    assert "url.origin !== self.location.origin" in sw
    # A redirected answer (a proxy's login page) must never be precached.
    assert "!res.ok || res.redirected" in sw
    assert "res.ok && !res.redirected" in sw
    # Updates are applied from the in-app banner, never forced mid-session.
    assert sw.count("skipWaiting()") == 1 and '"SKIP_WAITING"' in sw


def test_service_worker_served_at_root_scope(client) -> None:
    """The SW must be at /sw.js so its scope covers the whole origin."""
    r = client.get("/sw.js")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/javascript")
    assert "self.addEventListener" in r.text


def test_service_worker_cache_version_and_headers(client) -> None:
    r = client.get("/sw.js")
    assert r.status_code == 200
    assert 'const CACHE_PREFIX = "spendit-shell-";' in r.text
    assert f'const CACHE = CACHE_PREFIX + "{main.shell_version()}";' in r.text
    assert main.SHELL_VERSION_TOKEN not in r.text
    # The raw file keeps the placeholder; only the /sw.js route fills it in.
    assert main.SHELL_VERSION_TOKEN in client.get("/static/sw.js").text
    assert "no-cache" in r.headers.get("cache-control", "")
    assert r.headers.get("service-worker-allowed") == "/"


def test_shell_version_changes_when_any_static_asset_changes(tmp_path, monkeypatch) -> None:
    """The cache name is a content hash, so shipping a changed shell can never
    leave installed clients on a stale cache."""
    (tmp_path / "icons").mkdir()
    (tmp_path / "app.js").write_text("console.log(1);")
    (tmp_path / "icons" / "icon.svg").write_text("<svg/>")
    monkeypatch.setattr(main, "STATIC_DIR", tmp_path)

    original = main.shell_version()
    assert re.fullmatch(r"[0-9a-f]{12}", original)
    assert main.shell_version() == original  # stable for identical content

    (tmp_path / "app.js").write_text("console.log(2);")
    edited = main.shell_version()
    assert edited != original

    (tmp_path / "icons" / "icon.svg").rename(tmp_path / "icons" / "logo.svg")
    assert main.shell_version() not in {original, edited}


def test_shell_version_changes_when_shell_headers_change(monkeypatch) -> None:
    """The cached `/` keeps the headers it was precached with, so tightening
    the CSP must roll the cache too."""
    original = main.shell_version()
    monkeypatch.setitem(main._SHELL_HEADERS, "Referrer-Policy", "same-origin")
    assert main.shell_version() != original


def test_every_static_asset_the_shell_loads_is_precached(client) -> None:
    """A file index.html needs but the worker does not precache would be
    missing on the first offline start."""
    html = client.get("/").text
    sw_text = client.get("/sw.js").text
    shell_block = re.search(r"SHELL\s*=\s*\[(.*?)\];", sw_text, re.S).group(1)
    shell = set(re.findall(r'"(/[^"]*)"', shell_block))
    linked = set(re.findall(r'(?:src|href)="(/static/[^"]+)"', html))
    assert linked, "no static assets found in index.html"
    assert linked <= shell, f"not precached: {sorted(linked - shell)}"


def test_service_worker_lets_sign_in_navigation_reach_the_network(client) -> None:
    """The app's "Sign in" action and the worker must agree on the marker."""
    assert 'url.searchParams.has("reauth")' in client.get("/sw.js").text
    app_js = client.get("/static/app.js").text
    assert "/?reauth=" in app_js
    # ...and the app must leave that URL again once it has loaded.
    assert 'has("reauth")' in app_js and 'window.location.replace("/")' in app_js


def test_shell_document_sends_security_and_revalidation_headers(client) -> None:
    r = client.get("/")
    assert r.headers["cache-control"] == "no-cache"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["referrer-policy"] == "no-referrer"
    csp = r.headers["content-security-policy"]
    assert "default-src 'self'" in csp
    assert "img-src 'self' data:" in csp
    assert "frame-ancestors 'none'" in csp
    assert "unsafe-inline" not in csp and "unsafe-eval" not in csp


def test_shell_loads_no_third_party_or_inline_code(client) -> None:
    """Everything the shell needs is same-origin, so the strict CSP holds and
    the app works fully offline."""
    html = client.get("/").text
    assert "http://" not in html and "https://" not in html
    assert not re.search(r"<script(?![^>]*\bsrc=)", html), "inline <script> found"
    assert not re.search(r"<style\b|\sstyle=|\son[a-z]+=", html), "inline style/handler found"
    for src in re.findall(r'<script[^>]*\bsrc="([^"]+)"', html):
        assert src.startswith("/static/"), src
        assert client.get(src).status_code == 200, src


def test_static_assets_must_be_revalidated(client) -> None:
    r = client.get("/static/app.js")
    assert r.headers["cache-control"] == "no-cache"
    assert r.headers.get("etag")
    cached = client.get("/static/app.js", headers={"if-none-match": r.headers["etag"]})
    assert cached.status_code == 304
    assert cached.headers["cache-control"] == "no-cache"


def test_manifest_is_valid_json_with_required_fields(client) -> None:
    r = client.get("/static/manifest.webmanifest")
    assert r.status_code == 200
    assert r.headers["content-type"].startswith("application/manifest+json")
    data = json.loads(r.text)
    for key in (
        "id",
        "name",
        "short_name",
        "description",
        "start_url",
        "scope",
        "display",
        "background_color",
        "theme_color",
        "categories",
        "icons",
        "shortcuts",
    ):
        assert key in data, f"manifest missing '{key}'"
    assert data["id"] == "/"
    assert data["start_url"] == "/"
    assert data["scope"] == "/"
    assert data["display"] == "standalone"
    assert data["background_color"] == "#ffffff"
    assert data["theme_color"] == "#1f3a47"
    assert len(data["icons"]) >= 5
    assert len(data["shortcuts"]) >= 2

    root_manifest = client.get("/manifest.webmanifest")
    assert root_manifest.status_code == 200
    assert root_manifest.headers["content-type"].startswith("application/manifest+json")
    assert json.loads(root_manifest.text) == data


def test_manifest_icons_and_shortcuts_are_valid(client) -> None:
    data = json.loads(client.get("/static/manifest.webmanifest").text)
    icons = data["icons"]

    assert all(ic.get("purpose") != "any maskable" for ic in icons)
    purposes = {(ic.get("sizes"), ic.get("type"), ic.get("purpose")) for ic in icons}
    for required in (
        ("192x192", "image/png", "any"),
        ("512x512", "image/png", "any"),
        ("192x192", "image/png", "maskable"),
        ("512x512", "image/png", "maskable"),
    ):
        assert required in purposes, f"missing icon entry {required}"

    to_check = list(icons)
    for sc in data["shortcuts"]:
        to_check.extend(sc.get("icons", []))

    for ic in to_check:
        res = client.get(ic["src"])
        assert res.status_code == 200, ic["src"]
        assert res.headers["content-type"].startswith(ic["type"]), ic["src"]
        if ic["type"] == "image/png":
            w_s, h_s = ic["sizes"].split("x")
            assert _png_dimensions(res.content) == (int(w_s), int(h_s)), ic["src"]


def test_manifest_screenshots_and_launch_handler(client) -> None:
    """Screenshots unlock the richer install dialog; each must match its
    declared size or browsers ignore it."""
    data = json.loads(client.get("/static/manifest.webmanifest").text)

    assert data["launch_handler"]["client_mode"][0] == "navigate-existing"

    shots = data["screenshots"]
    assert {sc["form_factor"] for sc in shots} == {"narrow", "wide"}
    for sc in shots:
        assert sc["label"], sc["src"]
        res = client.get(sc["src"])
        assert res.status_code == 200, sc["src"]
        assert res.headers["content-type"].startswith(sc["type"]), sc["src"]
        w_s, h_s = sc["sizes"].split("x")
        width, height = _png_dimensions(res.content)
        assert (width, height) == (int(w_s), int(h_s)), sc["src"]
        assert (width > height) == (sc["form_factor"] == "wide"), sc["src"]


def test_html_head_pwa_metadata_matches_manifest(client) -> None:
    html = client.get("/").text
    manifest = json.loads(client.get("/static/manifest.webmanifest").text)

    assert f'<meta name="theme-color" content="{manifest["theme_color"]}"' in html
    assert '<meta name="description"' in html
    assert '<meta name="apple-mobile-web-app-capable" content="yes"' in html
    assert '<meta name="mobile-web-app-capable" content="yes"' in html
    assert 'rel="apple-touch-icon"' in html
    assert "/static/icons/apple-touch-icon.png" in html

    for path in ("/static/icons/apple-touch-icon.png", "/apple-touch-icon.png"):
        r = client.get(path)
        assert r.status_code == 200, path
        assert r.headers["content-type"].startswith("image/png"), path
        assert _png_dimensions(r.content) == (180, 180), path

    fav = client.get("/static/icons/favicon-32.png")
    assert fav.status_code == 200
    assert fav.headers["content-type"].startswith("image/png")
    assert _png_dimensions(fav.content) == (32, 32)


def test_all_service_worker_shell_assets_are_reachable(client) -> None:
    sw_text = client.get("/sw.js").text
    match = re.search(r"const\s+SHELL\s*=\s*\[(.*?)\];", sw_text, re.DOTALL)
    assert match, "SHELL array not found in sw.js"
    paths = re.findall(r'"(/[^"]*)"', match.group(1))
    assert len(paths) >= 10
    for path in paths:
        r = client.get(path)
        assert r.status_code == 200, f"SHELL asset unreachable: {path}"


def test_static_assets_are_served(client) -> None:
    for path in (
        "/static/app.js",
        "/static/styles.css",
        "/static/icons/icon.svg",
    ):
        r = client.get(path)
        assert r.status_code == 200, path
        assert r.content, f"{path} returned empty body"


def test_unknown_route_returns_404(client) -> None:
    assert client.get("/does-not-exist").status_code == 404


def test_index_includes_category_suggestions_and_report_table(client) -> None:
    r = client.get("/")
    assert r.status_code == 200
    assert 'id="category-suggestions"' in r.text
    assert 'id="report-form-table"' in r.text


def test_index_includes_the_report_window_picker(client) -> None:
    """Daily is read one month at a time and Monthly one year at a time."""
    html = client.get("/").text
    for element_id in ("window-nav", "window-prev", "window-select", "window-next"):
        assert f'id="{element_id}"' in html, element_id


def test_hidden_attribute_not_overridden_by_queued_badge(client) -> None:
    css = client.get("/static/styles.css").text
    assert "[hidden] { display: none !important; }" in css
    assert ".queued-badge[hidden] { display: none; }" in css

    js = client.get("/static/app.js").text
    assert '<span class="queued-badge"' not in js


def test_amount_input_limit_matches_server_validation(client) -> None:
    """The form must refuse what the API would reject, or an entry typed
    offline is queued only to be dropped when it finally reaches the server."""
    from app.schemas import _MAX_AMOUNT

    html = client.get("/").text
    assert f'max="{_MAX_AMOUNT}"' in re.search(r'<input id="amount"[^>]*>', html).group(0)
    over = client.post("/api/expenses", json={"amount": _MAX_AMOUNT * 10, "category": "X"})
    assert over.status_code == 422
