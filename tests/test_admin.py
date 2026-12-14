"""Admin auth, drafts vs published scans and the login rate limit, on a temp outputs dir.

Run:  .venv/bin/python tests/test_admin.py"""

import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
TMP = tempfile.TemporaryDirectory()
os.environ.update(ADMIN_PASSWORD="test-pw", TRAILO_OUTPUTS=TMP.name, TRAILO_ASSETS=TMP.name + "/assets")
import server  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

OUT = Path(TMP.name)


def make_scan(sid, published=None):
    d = OUT / sid
    d.mkdir(exist_ok=True)
    (d / "scene.json").write_text(json.dumps({"walls": [], "objects": []}))
    job = {"id": sid, "name": sid, "status": "done", "created": 1.0}
    server.jobs[sid] = job
    if published is not None:
        (d / "meta.json").write_text(json.dumps({"name": sid, "published": published}))


def client(login=True, ip="1.1.1.1", header=True):
    c = TestClient(server.app, headers={"X-Real-IP": ip, **({"X-Trailo": "1"} if header else {})})
    if login:
        assert c.post("/api/admin/login", json={"password": "test-pw"}).status_code == 200
    return c


def test_writes_need_cookie_and_header():
    make_scan("pub")
    anon = client(login=False)
    pin = {"name": "Pin", "pos": [1, 0, 1]}
    for method, url, kw in [("post", "/api/scans/pub/pois", {"json": pin}), ("delete", "/api/scans/pub/pois/x", {}),
                            ("post", "/api/uploads", {"json": {"filename": "a.mp4", "size": 5}}),
                            ("patch", "/api/admin/scans/pub", {"json": {"name": "n"}}),
                            ("delete", "/api/admin/scans/pub", {}), ("put", "/api/scans/pub/labels", {"json": {"labels": []}}),
                            ("post", "/api/admin/scans/pub/rebuild-nav", {}), ("post", "/api/admin/scans/pub/compress", {}),
                            ("post", "/api/admin/scans/pub/autolabel", {"json": {}}), ("post", "/api/admin/default", {"json": {"scan": "pub"}})]:
        assert getattr(anon, method)(url, **kw).status_code == 401, (method, url)
    assert anon.get("/api/admin/me").json() == {"admin": False}
    adm = client()
    assert adm.get("/api/admin/me").json() == {"admin": True}
    assert adm.post("/api/scans/pub/pois", json=pin).status_code == 200
    no_header = client(login=False, header=False)
    no_header.cookies.update(adm.cookies)
    assert no_header.post("/api/scans/pub/pois", json=pin).status_code == 403, "X-Trailo required"
    assert no_header.get("/api/admin/me").json() == {"admin": True}, "reads need only the cookie"
    bad = client(login=False)
    bad.cookies.set("trailo_admin", "9999999999.deadbeef")
    assert bad.post("/api/scans/pub/pois", json=pin).status_code == 401, "forged cookie"
    r = client(login=False).post("/api/admin/login", json={"password": "test-pw"})
    ck = r.headers["set-cookie"].lower()
    assert "httponly" in ck and "samesite=strict" in ck and "path=/" in ck and "secure" not in ck
    r = client(login=False).post("/api/admin/login", json={"password": "test-pw"}, headers={"X-Forwarded-Proto": "https"})
    assert "secure" in r.headers["set-cookie"].lower()
    assert adm.post("/api/admin/logout").status_code == 200


def test_public_reads_stay_open():
    make_scan("pub")
    anon = client(login=False)
    for url in ("/api/jobs", "/api/site", "/results/pub/scene.json", "/api/scans/pub/pois"):
        assert anon.get(url).status_code == 200, url


def test_drafts_are_private():
    make_scan("old")                         # no meta.json: published, so nothing disappears for visitors
    make_scan("draft", published=False)
    anon, adm = client(login=False), client()
    ids = lambda c: {j["id"] for j in c.get("/api/jobs").json()}  # noqa: E731
    assert "old" in ids(anon) and "draft" not in ids(anon)
    assert {"old", "draft"} <= ids(adm)
    assert anon.get("/results/draft/scene.json").status_code == 404
    assert anon.get("/api/scans/draft/pois").status_code == 404
    assert anon.get("/api/jobs/draft").status_code == 404
    assert adm.get("/results/draft/scene.json").status_code == 200
    assert anon.get("/results/old/scene.json").status_code == 200
    # publish, then it is public
    assert adm.patch("/api/admin/scans/draft", json={"published": True, "name": "Draft two"}).json()["published"] is True
    assert "draft" in ids(anon) and anon.get("/results/draft/scene.json").status_code == 200
    assert next(j for j in anon.get("/api/jobs").json() if j["id"] == "draft")["name"] == "Draft two"
    # running scans never show to the public, even if published
    server.jobs["run"] = {"id": "run", "status": "running", "name": "run", "created": 2.0}
    (OUT / "run").mkdir(exist_ok=True)
    assert "run" not in ids(anon) and "run" in ids(adm)
    assert adm.patch("/api/admin/scans/run", json={"published": True}).status_code == 409
    del server.jobs["run"]


def test_default_and_delete():
    make_scan("a", published=True)
    make_scan("b", published=False)
    adm = client()
    assert adm.post("/api/admin/default", json={"scan": "b"}).status_code == 409, "a draft can't be the default"
    assert adm.post("/api/admin/default", json={"scan": "a"}).status_code == 200
    assert client(login=False).get("/api/site").json() == {"default_scan": "a"}
    assert adm.delete("/api/admin/scans/a").status_code == 409, "the default is protected"
    assert adm.patch("/api/admin/scans/a", json={"published": False}).status_code == 409
    assert adm.delete("/api/admin/scans/b").status_code == 200
    assert not (OUT / "b").exists() and "b" not in server.jobs
    assert adm.delete("/api/admin/scans/nope").status_code == 404


def test_labels():
    make_scan("a", published=True)
    adm, anon = client(), client(login=False)
    names = [l["name"] for l in anon.get("/api/scans/a/labels").json()["labels"]]
    assert "Main hall" in names and "Help desk" in names, "defaults"
    r = adm.put("/api/scans/a/labels", json={"labels": [{"name": "Juspay booth", "category": "Info!", "note": "near the screen"},
                                                       {"name": "juspay booth"}, {"name": " "}]})
    assert r.json()["labels"] == [{"name": "Juspay booth", "category": "info", "note": "near the screen"}]
    assert anon.get("/api/scans/a/labels").json() == r.json()


def test_upload_limit():
    adm = client()
    os.environ["MAX_UPLOAD_MB"] = "1"
    try:
        assert adm.post("/api/uploads", json={"filename": "a.mp4", "size": 2 * 1024**2}).status_code == 413
        assert adm.post("/api/uploads", json={"filename": "a.mp4", "size": 1000}).status_code == 200
    finally:
        del os.environ["MAX_UPLOAD_MB"]


def test_pages_and_unconfigured():
    anon = client(login=False)
    for url in ("/admin", "/admin/", "/admin/edit"):
        r = anon.get(url)
        assert r.status_code == 200 and r.headers["x-robots-tag"] == "noindex" and r.headers["cache-control"] == "no-store", url
    assert "Edit" not in anon.get("/").text[:0] and anon.get("/").status_code == 200
    pw = os.environ.pop("ADMIN_PASSWORD")
    try:
        assert anon.get("/api/admin/me").status_code == 503
        assert anon.post("/api/admin/login", json={"password": ""}).status_code == 503
        assert anon.post("/api/scans/pub/pois", json={"name": "x", "pos": [0, 0, 0]}).status_code == 503
    finally:
        os.environ["ADMIN_PASSWORD"] = pw


def test_nav_edits():
    import numpy as np
    make_scan("nav", published=True)
    d = OUT / "nav"
    rng = np.random.default_rng(0)
    pts = np.concatenate([np.c_[rng.uniform(0, 4, 20000), rng.normal(0, 0.005, 20000), rng.uniform(0, 4, 20000)]]).astype(np.float32)
    (d / "points.bin").write_bytes(np.uint32(len(pts)).tobytes() + pts.tobytes())
    (d / "scene.json").write_text(json.dumps({"walls": [], "objects": [], "ceiling_height": 2.6, "bounds": {"min": [0, 0, 0], "max": [4, 2, 4]},
                                              "floor_extent": {"min": [0, 0], "max": [4, 4]}}))
    anon, adm = client(login=False), client()
    assert anon.get("/api/scans/nav/nav-edits").status_code == 401
    assert anon.put("/api/admin/scans/nav/nav-edits", json={}).status_code == 401
    assert adm.get("/api/scans/nav/nav-edits").json() == {"open": [], "block": []}
    sq = [[1, 1], [2, 1], [2, 2], [1, 2]]
    r = adm.put("/api/admin/scans/nav/nav-edits", json={"open": [{"a": [1, 3], "b": [2, 3], "width": 9}], "block": [{"polygon": sq}]})
    assert r.status_code == 200, r.text
    j = r.json()
    assert j["walkable_m2"] < j["before_m2"] or j["before_m2"] == 0 and j["walkable_m2"] > 0
    assert j["open"][0]["width"] == 3.0 and adm.get("/api/scans/nav/nav-edits").json()["block"][0]["polygon"]
    assert (d / "nav.json").exists() and adm.post("/api/admin/scans/nav/rebuild-nav").status_code == 200
    bad = [{"open": [{"a": [0, 0], "b": [90, 0]}]}, {"open": [{"a": [0, "x"], "b": [1, 0]}]}, {"open": [{"a": [0, 0], "b": [0, 0.01]}]},
           {"block": [{"polygon": [[0, 0], [1, 1], [1, 0], [0, 1]]}]}, {"block": [{"polygon": [[0, 0], [1, 1]]}]},
           {"open": [{"a": [0, 0], "b": [1, 0]}] * 51}, {"open": [{"a": [0, 0], "b": [1, float("nan")]}]}]
    for b in bad:
        try:
            code = adm.put("/api/admin/scans/nav/nav-edits", json=b).status_code
        except ValueError:
            code = 400                                 # NaN cannot even be encoded as JSON
        assert code == 400, (b, code)


def test_rate_limit():
    c = client(login=False, ip="9.9.9.9")
    for _ in range(10):
        assert c.post("/api/admin/login", json={"password": "wrong"}).status_code == 401
    assert c.post("/api/admin/login", json={"password": "wrong"}).status_code == 429
    assert c.post("/api/admin/login", json={"password": "test-pw"}).status_code == 429, "locked out even with the right password"
    assert client(ip="8.8.8.8").get("/api/admin/me").json()["admin"], "other addresses are unaffected"


if __name__ == "__main__":
    with TestClient(server.app):         # runs startup
        for name, fn in list(globals().items()):
            if name.startswith("test_"):
                fn()
    print("ok  admin auth, drafts, rate limit")
