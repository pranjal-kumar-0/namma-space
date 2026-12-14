"""Map geo: validation, footprint from a nav grid, and /api/places listing only published scans with geo.

Run:  .venv/bin/python tests/test_geo.py"""

import base64
import json
import math
import os
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("ADMIN_PASSWORD", "test-pw")

from roomkit import geo  # noqa: E402


def test_validation():
    up = geo.clean_geo({"lat": 19.1334, "lng": 72.9133, "heading_deg": 30, "altitude_m": 10.5})
    assert up["altitude_m"] == 10.5, up
    try:
        geo.clean_geo({"lat": 19.1334, "lng": 72.9133, "altitude_m": 900})
        raise AssertionError("altitude 900 accepted")
    except ValueError:
        pass
    ok = geo.clean_geo({"lat": 19.1334, "lng": 72.9133, "heading_deg": 30})
    assert ok == {"lat": 19.1334, "lng": 72.9133, "heading_deg": 30.0, "scale": 1.0, "altitude_m": 0.0}, ok
    for bad in [{"lat": 91, "lng": 0, "heading_deg": 0}, {"lat": 0, "lng": -181, "heading_deg": 0},
                {"lat": 0, "lng": 0, "heading_deg": 361}, {"lat": 0, "lng": 0, "heading_deg": -1},
                {"lat": "x", "lng": 0, "heading_deg": 0}, {"lng": 0, "heading_deg": 0},
                {"lat": float("nan"), "lng": 0, "heading_deg": 0},
                {"lat": 0, "lng": 0, "heading_deg": 0, "scale": 0}, "nope"]:
        try:
            geo.clean_geo(bad)
        except ValueError:
            continue
        raise AssertionError(f"accepted {bad}")


def test_convention():
    e, n = geo.scan_to_en(0, -10, 0)           # forward (-z) is north at heading 0
    assert abs(e) < 1e-9 and abs(n - 10) < 1e-9
    e, n = geo.scan_to_en(5, 0, 0)             # +x is east
    assert abs(e - 5) < 1e-9 and abs(n) < 1e-9
    e, n = geo.scan_to_en(0, -10, 90)          # heading 90: -z points east
    assert abs(e - 10) < 1e-6 and abs(n) < 1e-6
    e, n = geo.scan_to_en(0, -10, 180, 2)
    assert abs(e) < 1e-6 and abs(n + 20) < 1e-6


def nav_grid(rooms, cell=0.05, w=300, h=200, origin=(-2.0, -3.0)):
    cm = np.zeros((h, w), np.uint8)
    for x0, z0, x1, z1 in rooms:           # metres
        i0, i1 = int((x0 - origin[0]) / cell), int((x1 - origin[0]) / cell)
        j0, j1 = int((z0 - origin[1]) / cell), int((z1 - origin[1]) / cell)
        cm[j0:j1, i0:i1] = 40
    return {"origin": list(origin), "cell": cell, "w": w, "h": h, "radius": .25, "walkable": int((cm > 0).sum()),
            "clearance": base64.b64encode(cm.tobytes()).decode()}


def test_footprint():
    nav = nav_grid([(0, 0, 4, 3)])
    fp = geo.footprint(nav)
    assert 4 <= len(fp) <= geo.MAX_POINTS
    xs, zs = [p[0] for p in fp], [p[1] for p in fp]
    # the 4 x 3 m room, grown by about 0.3 m on each side
    assert -0.5 < min(xs) < 0 and 4 < max(xs) < 4.5 and -0.5 < min(zs) < 0 and 3 < max(zs) < 3.5, (min(xs), max(xs), min(zs), max(zs))
    assert geo.footprint({**nav, "clearance": base64.b64encode(bytes(300 * 200)).decode()}) == []
    # a ragged outline stays under the point limit
    ragged = nav_grid([(0, 0, 8, 5)])
    cm = np.frombuffer(base64.b64decode(ragged["clearance"]), np.uint8).reshape(200, 300).copy()
    for j in range(0, 200, 7):
        cm[j, : 60 + int(30 * math.sin(j))] = 0
    ragged["clearance"] = base64.b64encode(cm.tobytes()).decode()
    assert len(geo.footprint(ragged, max_points=50)) <= 50


def test_api():
    import server
    from fastapi.testclient import TestClient
    with tempfile.TemporaryDirectory() as tmp:
        server.OUTPUTS = Path(tmp)
        for sid, published, has_geo in [("a", True, True), ("b", False, True), ("c", True, False)]:
            d = Path(tmp) / sid
            d.mkdir()
            (d / "scene.json").write_text(json.dumps({"walls": [], "objects": []}))
            (d / "nav.json").write_text(json.dumps(nav_grid([(0, 0, 4, 3)])))
            (d / "pois.json").write_text(json.dumps([{"id": "1", "name": "Desk"}, {"id": "2", "name": "Z", "kind": "zone"}]))
            server.jobs[sid] = {"id": sid, "name": sid, "status": "done", "created": 1.0}
            meta = {"name": sid.upper(), "published": published}
            if has_geo:
                meta["geo"] = {"lat": 19.1334, "lng": 72.9133, "heading_deg": 0, "scale": 1}
            (d / "meta.json").write_text(json.dumps(meta))
        (Path(tmp) / "a" / "model.tiny.glb").write_bytes(b"glb")
        c = TestClient(server.app, headers={"X-Trailo": "1"})
        r = c.get("/api/places")
        assert r.status_code == 200
        ps = r.json()
        assert [p["id"] for p in ps] == ["a"], ps
        p = ps[0]
        assert p["name"] == "A" and p["places_count"] == 1 and p["geo"]["lat"] == 19.1334
        assert 4 <= len(p["footprint"]) <= 200 and p["tiny"].startswith("/results/a/model.tiny.glb") and p["sizes"]["tiny"] == 3
        assert c.get("/results/a/model.tiny.glb").status_code == 200
        # admin patch: validate, set, clear
        assert c.patch("/api/admin/scans/c", json={"geo": {"lat": 1, "lng": 2, "heading_deg": 0}}).status_code == 401
        assert c.post("/api/admin/login", json={"password": os.environ["ADMIN_PASSWORD"]}).status_code == 200
        assert c.patch("/api/admin/scans/c", json={"geo": {"lat": 95, "lng": 2, "heading_deg": 0}}).status_code == 400
        assert c.patch("/api/admin/scans/c", json={"geo": {"lat": 1, "lng": 2, "heading_deg": 400}}).status_code == 400
        r = c.patch("/api/admin/scans/c", json={"geo": {"lat": 1, "lng": 2, "heading_deg": 45}})
        assert r.status_code == 200 and r.json()["geo"]["heading_deg"] == 45.0, r.text
        assert sorted(p["id"] for p in c.get("/api/places").json()) == ["a", "c"]
        assert c.patch("/api/admin/scans/c", json={"name": "C2"}).json()["geo"]["lat"] == 1, "other patches keep geo"
        r = c.patch("/api/admin/scans/c", json={"geo": None})
        assert r.status_code == 200 and r.json()["geo"] is None
        assert [p["id"] for p in c.get("/api/places").json()] == ["a"]
        for k in "abc":
            del server.jobs[k]


if __name__ == "__main__":
    test_validation()
    test_convention()
    test_footprint()
    test_api()
    print("ok  geo")
