"""Zone outlines: validation in roomkit.zones and the POI API accepting / rejecting zones.

Run:  .venv/bin/python tests/test_zones.py"""

import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from roomkit import zones  # noqa: E402


def bad(poly, why):
    try:
        zones.clean_polygon(poly)
    except ValueError as e:
        return str(e)
    raise AssertionError(f"accepted {why}: {poly}")


def test_clean():
    sq = [[0, 0], [0, 2], [2, 2], [2, 0]]                     # clockwise in x/z
    out = zones.clean_polygon(sq)
    assert zones.area(out) == 4, "square area / orientation"
    assert zones.clean_polygon([[0, 0], [2, 0], [2, 2], [2, 2.001], [0, 2], [0, 0]]) == [[0, 0], [2, 0], [2, 2], [0, 2]], \
        "repeated corner and explicit closing point dropped"
    assert len(zones.clean_polygon([[0, 0], [1, 0], [2, 0], [2, 2], [0, 2]])) == 4, "collinear corner dropped"
    bad([[0, 0], [1, 0]], "two corners")
    bad([[0, 0], [2, 2], [2, 0], [0, 2]], "a bow tie")
    bad([[0, 0], [0.3, 0], [0.3, 0.3]], "a sliver")
    bad([[0, 0], [1, "x"], [1, 1]], "text")
    bad([[0, 0, 0], [1, 0, 0], [1, 1, 0]], "3D corners")
    bad([[0, 0], [1e6, 0], [1, 1]], "far out corner")
    bad([[0, 0], [float("nan"), 0], [1, 1]], "NaN")
    bad([[i, (i % 2) * 0.5] for i in range(70)] + [[69, 5], [0, 5]], "too many corners")


def test_label_point():
    L = [[0, 0], [4, 0], [4, 1], [1, 1], [1, 4], [0, 4]]      # centroid lies outside the L
    x, z = zones.label_point(L)
    assert zones.contains(L, x, z), "label point inside an L"
    assert zones.label_point([[0, 0], [2, 0], [2, 2], [0, 2]]) == [1, 1]


def test_api():
    import server
    from fastapi.testclient import TestClient
    with tempfile.TemporaryDirectory() as tmp:
        server.OUTPUTS = Path(tmp)
        (Path(tmp) / "s").mkdir()
        (Path(tmp) / "s" / "scene.json").write_text(json.dumps({"walls": [], "objects": []}))
        server.jobs["s"] = {"id": "s", "status": "done"}
        os.environ["ADMIN_PASSWORD"] = "test-pw"
        c = TestClient(server.app, headers={"X-Trailo": "1"})
        assert c.post("/api/admin/login", json={"password": "test-pw"}).status_code == 200
        zone = {"name": "Hall", "category": "hall", "kind": "zone", "polygon": [[0, 0], [0, 3], [3, 3], [3, 0]]}
        r = c.post("/api/scans/s/pois", json=zone)
        assert r.status_code == 200, r.text
        z = r.json()
        assert z["kind"] == "zone" and z["pos"] == [1.5, 0.0, 1.5] and zones.area(z["polygon"]) == 9
        r = c.post("/api/scans/s/pois", json={**zone, "id": z["id"], "name": "Big hall"})
        assert r.json()["name"] == "Big hall" and len(c.get("/api/scans/s/pois").json()) == 1, "edit in place"
        for body, why in [({**zone, "polygon": [[0, 0], [1, 1]]}, "2 corners"),
                          ({**zone, "polygon": [[0, 0], [2, 2], [2, 0], [0, 2]]}, "self-crossing"),
                          ({k: v for k, v in zone.items() if k != "polygon"}, "zone without outline"),
                          ({**zone, "kind": "blob"}, "unknown kind"),
                          ({**zone, "name": "  "}, "blank name"),
                          ({"name": "Pin", "category": "door"}, "place without pos")]:
            r = c.post("/api/scans/s/pois", json=body)
            assert r.status_code in (400, 422), f"{why}: {r.status_code} {r.text}"
        r = c.post("/api/scans/s/pois", json={"name": "Pin", "pos": [1, 0, 1]})
        assert r.status_code == 200 and "polygon" not in r.json(), "plain places still work"
        assert c.delete(f"/api/scans/s/pois/{z['id']}").status_code == 200
        # AR markers: a place with a facing direction
        a = c.post("/api/scans/s/pois", json={"name": "Door marker", "category": "anchor", "kind": "anchor",
                                              "pos": [1, 0, 2], "yaw": 1.5708})
        assert a.status_code == 200 and a.json()["kind"] == "anchor" and a.json()["yaw"] == 1.5708, a.text
        assert c.post("/api/scans/s/pois", json={"name": "No facing", "kind": "anchor", "pos": [1, 0, 2]}).status_code == 400
        r = c.post("/api/scans/s/pois", json={"id": a.json()["id"], "name": "Door marker", "pos": [1, 0, 2]})
        assert "yaw" not in r.json() and "kind" not in r.json(), "a plain edit drops the anchor fields"
        del server.jobs["s"]


if __name__ == "__main__":
    test_clean()
    test_label_point()
    test_api()
    print("ok  zone validation and API")
