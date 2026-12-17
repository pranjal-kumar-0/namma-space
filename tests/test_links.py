"""Links between scans: transforms, the door finder, map positions and the API, on two synthetic rooms.

Room A is 4 x 4 m. Room B is a 2 m wide corridor scanned in its own frame (rotated 90 degrees, its floor
0.5 m lower) whose end touches A's east wall at z = 2.

Run:  .venv/bin/python tests/test_links.py"""

import base64
import json
import math
import os
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
TMP = tempfile.TemporaryDirectory()
os.environ.update(ADMIN_PASSWORD="test-pw", TRAILO_OUTPUTS=TMP.name, TRAILO_ASSETS=TMP.name + "/assets")
import server  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from roomkit import links as L  # noqa: E402

CELL = 0.05
T_TRUE = {"yaw_deg": 90.0, "x": 9.0, "z": 3.0, "y": 0.5}     # B's (x, z) -> A's; B's floor sits 0.5 m below A's


def grid(x0, z0, x1, z1, walk, h_cm=0):
    """nav.json for a box [x0, x1] x [z0, z1], walkable where walk(x, z)."""
    w, h = int(round((x1 - x0) / CELL)), int(round((z1 - z0) / CELL))
    xs, zs = x0 + (np.arange(w) + 0.5) * CELL, z0 + (np.arange(h) + 0.5) * CELL
    X, Z = np.meshgrid(xs, zs)
    c = np.where(walk(X, Z), 40, 0).astype(np.uint8)
    nav = {"origin": [x0, z0], "cell": CELL, "w": w, "h": h, "walkable": int((c > 0).sum()),
           "clearance": base64.b64encode(c.tobytes()).decode()}
    if h_cm:
        nav["height"] = base64.b64encode(np.full((h, w), h_cm, "<i2").tobytes()).decode()
    return nav


# A: 0..4 square, walkable 0.3 m in from its walls. B: corridor x -1..1, z 0..6 (its +z end at the door),
# walkable 0.3 m in; with T_TRUE its end lands at A's x = 4.3 (the wall between them is 0.3 m thick)
NAV_A = grid(-0.5, -0.5, 4.5, 4.5, lambda x, z: (x > 0.3) & (x < 3.7) & (z > 0.3) & (z < 3.7), h_cm=50)
NAV_B = grid(-1.5, -0.5, 1.5, 6.5, lambda x, z: (abs(x) < 0.7) & (z > 0.3) & (z < 5.7))
GEO_A = {"lat": 19.13, "lng": 72.91, "heading_deg": 30.0, "scale": 1.0, "altitude_m": 7.5}


def check_math():
    p = (0.3, 5.5)
    q = L.apply(T_TRUE, *p)
    back = L.apply(L.invert(T_TRUE), *q)
    assert np.allclose(back, p), "invert should undo apply"
    gb = L.geo_for(GEO_A, T_TRUE)
    T = L.from_geo(GEO_A, gb)
    assert abs(T["yaw_deg"] - 90) < 0.01 and abs(T["x"] - 9) < 0.02 and abs(T["z"] - 3) < 0.02, T
    # R90 takes B's corridor end (0, 6) to (-6, 0); shift it to A's (4.3, 2), just outside A's east wall
    Tn = {**T_TRUE, "x": 10.3, "z": 2.0}
    door, dy = L.find_door(NAV_A, NAV_B, Tn)
    assert abs(door["at"][0] - 4.0) < 0.15 and abs(door["at"][1] - 2.0) < 0.15, door
    assert door["dir"][0] > 0.95, f"door should point east into B: {door}"
    assert abs(dy - 0.5) < 0.01, f"B's floor is 0.5 m below A's: {dy}"
    o = L.oriented({"id": "x", "a": "A", "b": "B", "T": Tn, "door": door}, "B")
    assert o["other"] == "A" and o["door"]["dir"][1] > 0.95, f"seen from B the door points on along +z into A: {o}"
    assert abs(o["door"]["at"][0]) < 0.15 and abs(o["door"]["at"][1] - 6.0) < 0.25, o
    return Tn


def check_api(Tn):
    out = Path(TMP.name)
    for sid, nav, geo in (("A", NAV_A, GEO_A), ("B", NAV_B, L.geo_for(GEO_A, Tn))):
        d = out / sid
        d.mkdir()
        (d / "scene.json").write_text(json.dumps({"walls": [], "objects": []}))
        (d / "nav.json").write_text(json.dumps(nav))
        (d / "meta.json").write_text(json.dumps({"name": f"Room {sid}", "published": True, "geo": geo}))
        server.jobs[sid] = {"id": sid, "name": sid, "status": "done", "created": 1.0}
    anon = TestClient(server.app)
    adm = TestClient(server.app, headers={"X-Trailo": "1"})
    assert adm.post("/api/admin/login", json={"password": "test-pw"}).status_code == 200
    assert anon.post("/api/admin/links", json={"a": "A", "b": "B"}).status_code == 401
    r = adm.post("/api/admin/links", json={"a": "A", "b": "B"})
    assert r.status_code == 200, r.text
    lk = r.json()
    assert lk["other"]["name"] == "Room B" and abs(lk["T"]["yaw_deg"] - 90) < 0.1 and abs(lk["T"]["y"] - 0.5) < 0.01, lk
    seen = anon.get("/api/links", params={"scan": "B"}).json()
    assert len(seen) == 1 and seen[0]["other"]["id"] == "A", seen
    assert adm.post("/api/admin/links", json={"a": "B", "b": "A"}).status_code == 200
    assert len(json.loads((out / "links.json").read_text())) == 1, "relinking the same pair replaces the old link"
    # an exact T moves B's map position to agree
    adm.post("/api/admin/links", json={"a": "A", "b": "B", "T": {**Tn, "yaw_deg": 91}})
    gb = json.loads((out / "B" / "meta.json").read_text())["geo"]
    assert abs(gb["heading_deg"] - (GEO_A["heading_deg"] + 91)) < 0.01, gb
    lid = anon.get("/api/links", params={"scan": "A"}).json()[0]["id"]
    (out / "B" / "meta.json").write_text(json.dumps({"name": "Room B", "published": False, "geo": gb}))
    assert anon.get("/api/links", params={"scan": "A"}).json() == [], "a draft neighbour stays hidden from visitors"
    assert len(adm.get("/api/links", params={"scan": "A"}).json()) == 1
    assert adm.delete(f"/api/admin/links/{lid}").status_code == 200
    assert adm.get("/api/links", params={"scan": "A"}).json() == []


def main():
    Tn = check_math()
    check_api(Tn)
    print("ok  links")


if __name__ == "__main__":
    main()
