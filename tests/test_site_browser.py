"""Browser smoke test for the website (headless Chrome via Playwright, against a local server).

Skipped unless Playwright and Google Chrome are installed and site/data has been exported:
    pip install playwright   # uses the installed Chrome; no browser download needed
    make site && make site-test
"""

import json
import socket
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

import pandas as pd
import pytest

from conftest import fake_cfs, fake_epr
from nola import config, socrata

SITE = config.ROOT / "site"
playwright = pytest.importorskip("playwright.sync_api")
pytestmark = pytest.mark.skipif(not (SITE / "data" / "manifest.json").exists(), reason="run `make site` first")


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *a):
        pass


@pytest.fixture(scope="module")
def server():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    httpd = ThreadingHTTPServer(("127.0.0.1", port), partial(Quiet, directory=str(SITE)))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{port}/"
    httpd.shutdown()


@pytest.fixture(scope="module")
def browser():
    with playwright.sync_playwright() as p:
        try:
            b = p.chromium.launch(channel="chrome", headless=True, args=["--use-gl=angle", "--enable-unsafe-swiftshader"])
        except Exception as e:  # noqa: BLE001
            pytest.skip("Chrome not available: {}".format(e))
        yield b
        b.close()


def _records(df):
    return [{k: (v if isinstance(v, dict) else (None if pd.isna(v) else str(v))) for k, v in r.items()}
            for r in df.to_dict(orient="records")]


def _sample_cfs_csv(path, year=2027):
    """A Calls for Service CSV with data.nola.gov's export column names (NOPD_Item, TypeText...)."""
    d = fake_cfs(400, year=year, seed=3)
    pt = d["location"].map(lambda p: "POINT ({} {})".format(*p["coordinates"]))
    out = pd.DataFrame({"NOPD_Item": d["nopd_item"], "Type_": d["type_"], "TypeText": d["typetext"], "Priority": d["priority"],
                        "MapX": d["mapx"], "MapY": d["mapy"], "TimeCreate": d["timecreate"], "TimeClosed": d["timeclosed"],
                        "Disposition": d["disposition"], "SelfInitiated": d["selfinitiated"], "Beat": d["beat"],
                        "BLOCK_ADDRESS": d["block_address"], "PoliceDistrict": d["policedistrict"], "Location": pt})
    out.to_csv(path, index=False)
    return path


def _mock_socrata(context, slow_311=False):
    """Route data.nola.gov + the Discovery API to fixture rows for a fictional 2026."""
    cfs = fake_cfs(500, year=2026, seed=5)
    tidy = socrata._tidy(cfs.copy()).assign(location=cfs["location"])
    cfs_rows = _records(tidy)
    epr_rows = [{"item_number": r["item_number"], "report_type": r["report_type"]} for r in _records(fake_epr(cfs, frac=0.4, seed=6))]
    cfs_fields = list(tidy.columns)

    def handle(route):
        url = route.request.url
        if "api/catalog/v1" in url:
            body = {"results": [{"resource": {"id": "test-2026", "name": "Calls for Service 2026"}},
                                {"resource": {"id": "tepr-2026", "name": "Electronic Police Report 2026"}}]}
        elif "/api/views/test-2026.json" in url:
            body = {"name": "Calls for Service 2026", "rowsUpdatedAt": 1790000000, "columns": [{"fieldName": f} for f in cfs_fields]}
        elif "/api/views/tepr-2026.json" in url:
            body = {"name": "Electronic Police Report 2026", "rowsUpdatedAt": 1790000000,
                    "columns": [{"fieldName": "item_number"}, {"fieldName": "report_type"}]}
        elif "/api/views/2jgv-pqrq.json" in url:
            if slow_311:
                return  # never answers: lets the test press Cancel
            body = {"name": "311", "rowsUpdatedAt": 1, "columns": []}
        elif "/resource/" in url and "count" in url:
            body = [{"count": str(len(cfs_rows) if "test-2026" in url else len(epr_rows))}]
        elif "/resource/test-2026.json" in url:
            body = cfs_rows if "offset=0" in url or "%24offset=0" in url else []
        elif "/resource/tepr-2026.json" in url:
            body = epr_rows if "offset=0" in url or "%24offset=0" in url else []
        else:
            return route.continue_()
        route.fulfill(status=200, content_type="application/json", headers={"Access-Control-Allow-Origin": "*"}, body=json.dumps(body))

    context.route("https://data.nola.gov/**", handle)
    context.route("https://api.us.socrata.com/**", handle)


def _open(browser, url, **kw):
    ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
    if kw.get("mock"):
        _mock_socrata(ctx, slow_311=kw.get("slow_311", False))
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
    page.goto(url)
    page.wait_for_selector("body[data-ready='1']", timeout=60000)
    page.wait_for_timeout(800)
    return ctx, page, errors


def _total(page):
    return page.evaluate("window.__nola.data.hexes.count.reduce((a, b) => a + b, 0)")


def test_loads_toggles_selects_and_shares(server, browser):
    ctx, page, errors = _open(browser, server)
    # 1. baked data loaded: map hexes + grid
    n0 = page.evaluate("window.__nola.data.hexes.cells.length")
    assert n0 > 300
    assert "Citywide" in page.inner_text("#gridtitle")
    # 2. toggling a dataset changes both the map and the grid
    g0 = page.inner_text("#gridtitle")
    page.check("[data-cond='1']")            # illegal dumping
    page.uncheck("[data-police]")
    page.wait_for_function("!window.__nola.state.police && window.__nola.data.grid.dataset === 's311'")
    assert "311" in page.inner_text("#gridtitle") and page.inner_text("#gridtitle") != g0
    assert page.evaluate("window.__nola.data.hexes.s.reduce((a, b) => a + b, 0)") > 1000
    page.check("[data-police]")
    page.wait_for_function("window.__nola.state.police && window.__nola.data.grid.dataset === 'cfs'")
    # 3. clicking a hex sets the grid scope
    box = page.locator("#map").bounding_box()
    pt = page.evaluate("""(() => { const d = window.__nola.overlay._deck; const W = d.width, H = d.height;
        for (let y = 0.3; y < 0.8; y += 0.05) for (let x = 0.3; x < 0.8; x += 0.05) {
          const o = d.pickObject({x: W * x, y: H * y}); if (o && o.layer.id === 'fill') return [W * x, H * y]; } return null; })()""")
    assert pt, "no hex found to click"
    page.mouse.click(box["x"] + pt[0], box["y"] + pt[1])
    page.wait_for_function("window.__nola.state.scope.type === 'hex'")
    page.wait_for_selector("#detail:not([hidden])")
    assert "hex" in page.inner_text("#gridtitle")
    page.keyboard.press("Escape")
    page.wait_for_function("window.__nola.state.scope.type === 'city'")
    # 4. selecting grid cells filters the map
    t_all = _total(page)
    gb = page.locator("#gridcanvas").bounding_box()
    cw = (gb["width"] - 50) / 24
    page.mouse.click(gb["x"] + 40 + cw * 2.5, gb["y"] + 18 + 10)        # Mon 02:00 -> weekday overnight block
    page.wait_for_function("window.__nola.state.gridSel.length === 1")
    page.wait_for_timeout(500)
    t_sel = _total(page)
    assert 0 < t_sel < t_all
    # 7. share URL restores the same view
    page.click("#btn-share")
    url = page.input_value("#share-url")
    assert "cells=" in url
    ctx2, page2, err2 = _open(browser, url)
    assert page2.evaluate("JSON.stringify(window.__nola.state.gridSel)") == page.evaluate("JSON.stringify(window.__nola.state.gridSel)")
    assert abs(_total(page2) - t_sel) < 1e-6
    # 8. no console errors
    assert not [e for e in errors + err2 if "basemaps.cartocdn" not in e], errors + err2
    ctx.close()
    ctx2.close()


def test_upload_detects_cfs(server, browser, tmp_path):
    ctx, page, errors = _open(browser, server)
    f = _sample_cfs_csv(tmp_path / "sample_cfs.csv")
    page.click("[data-add]")
    page.click("[data-tab='upload']")
    page.set_input_files("#up-file", str(f))
    page.wait_for_selector("#up-known", timeout=20000)
    assert "Calls for Service" in page.inner_text("#up-step")
    page.click("#up-known")
    page.wait_for_selector("#up-step >> text=Added", timeout=20000)
    page.wait_for_function("window.__nola.data.years.includes(2027)", timeout=20000)
    assert page.evaluate("window.__nola.state.years[1]") == 2027
    assert "Uploaded" in page.inner_text("#sidebar")
    assert not errors, errors
    ctx.close()


def test_mocked_live_year_with_progress_and_cancel(server, browser):
    ctx, page, errors = _open(browser, server, mock=True)
    page.click("[data-add]")
    page.click("#live-discover")
    page.wait_for_selector("[data-load='cfs:2026']", timeout=20000)
    page.click("[data-load='cfs:2026']")
    page.wait_for_function("window.__nola.state.live.includes('cfs:2026')", timeout=60000)
    assert page.locator("#live-progress").is_visible()
    page.wait_for_function("window.__nola.data.years.includes(2026)", timeout=30000)
    assert "Live" in page.inner_text("#sidebar")
    assert page.evaluate("window.__nola.state.years[1]") == 2026
    ctx.close()
    # Cancel: a 311 pull that never answers
    ctx, page, errors = _open(browser, server, mock=True, slow_311=True)
    page.click("[data-add]")
    page.click("#live-discover")
    page.wait_for_selector("[data-load='s311:2026']", timeout=20000)
    page.click("[data-load='s311:2026']")
    page.wait_for_selector("#live-progress:not([hidden])")
    page.click("#live-cancel")
    page.wait_for_selector("#live-msg >> text=Cancelled", timeout=20000)
    ctx.close()
