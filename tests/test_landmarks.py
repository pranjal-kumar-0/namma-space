"""AR landmarks (two points on a known door etc.) through the POI API.

Run:  .venv/bin/python tests/test_landmarks.py"""

import base64
import json
import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
os.environ.setdefault("ADMIN_PASSWORD", "test-pw")

JPEG = b"\xff\xd8\xff\xe0" + b"\0" * 200


def photo(n=200, raw=JPEG):
    return "data:image/jpeg;base64," + base64.b64encode(raw + b"\0" * n).decode()


def test_api():
    import server
    from fastapi.testclient import TestClient
    with tempfile.TemporaryDirectory() as tmp:
        server.OUTPUTS = Path(tmp)
        (Path(tmp) / "s").mkdir()
        bounds = {"min": [-25, -0.3, -9], "max": [25, 3.7, 8]}
        (Path(tmp) / "s" / "scene.json").write_text(json.dumps({"walls": [], "objects": [], "bounds": bounds}))
        server.jobs["s"] = {"id": "s", "status": "done"}
        c = TestClient(server.app, headers={"X-Trailo": "1"})
        assert c.post("/api/admin/login", json={"password": os.environ["ADMIN_PASSWORD"]}).status_code == 200
        lm = {"name": "Main entrance", "category": "landmark", "kind": "landmark", "a": [0, 0, -4.4], "b": [1.42, 0, -4.4],
              "hint": "Glass double door", "photo": photo()}
        r = c.post("/api/scans/s/pois", json=lm)
        assert r.status_code == 200, r.text
        j = r.json()
        assert j["kind"] == "landmark" and j["category"] == "landmark" and j["pos"] == [0.71, 0.0, -4.4], j
        assert j["a"] == [0, 0, -4.4] and j["hint"] == "Glass double door" and j["photo"].startswith("data:image/jpeg")
        # edit keeps one entry; clearing the hint and photo removes them
        r = c.post("/api/scans/s/pois", json={**lm, "id": j["id"], "hint": "", "photo": None})
        assert "hint" not in r.json() and "photo" not in r.json() and len(c.get("/api/scans/s/pois").json()) == 1
        for patch, why in [({"a": None}, "missing A"), ({"a": [0, 0]}, "2D point"),
                           ({"b": [0.1, 0, -4.4]}, "too close"), ({"b": [25, 0, -4.4]}, "too far and outside"),
                           ({"b": [0, 0, 8.5 + 3]}, "outside the scan"), ({"a": [-27, 0, -4.4]}, "A outside"),
                           ({"photo": "data:image/png;base64,AAAA"}, "not a jpeg url"),
                           ({"photo": photo(200_000)}, "photo over 120 KB"),
                           ({"photo": photo(raw=b"notajpegatall")}, "bytes are not a jpeg"),
                           ({"photo": "data:image/jpeg;base64,@@@@"}, "bad base64"),
                           ({"name": " "}, "blank name")]:
            r = c.post("/api/scans/s/pois", json={**lm, **patch})
            assert r.status_code in (400, 422), f"{why}: {r.status_code} {r.text}"
        r = c.post("/api/scans/s/pois", json={**lm, "hint": "x" * 300})
        assert r.status_code == 200 and len(r.json()["hint"]) == 120, "hint is cut to 120 characters"
        assert c.post("/api/scans/s/pois", json={**lm, "b": [20, 0, -4.4], "a": [0.5, 0, -4.4]}).status_code == 200, "19.5 m is allowed"
        del server.jobs["s"]


if __name__ == "__main__":
    test_api()
    print("ok  landmark API")
