"""Region proposals (roomkit.autolabel) and the auto-label endpoint with the fake provider.

Run:  .venv/bin/python tests/test_autolabel.py"""

import base64
import json
import os
import sys
import tempfile
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from roomkit import autolabel, llm, zones  # noqa: E402

CELL = 0.05


def synthetic_nav():
    """A 7 x 6 m hall, a 7 x 2 m corridor above it, joined by a narrow doorway."""
    W, H = int(8 / CELL), int(10 / CELL)
    walk = np.zeros((H, W), bool)
    walk[int(3 / CELL):int(9 / CELL), int(0.5 / CELL):int(7.5 / CELL)] = True          # hall, z 3..9
    walk[int(0.5 / CELL):int(2.5 / CELL), int(0.5 / CELL):int(7.5 / CELL)] = True      # corridor, z 0.5..2.5
    walk[int(2.5 / CELL):int(3 / CELL), int(3.85 / CELL):int(4.15 / CELL)] = True       # doorway, 0.3 m of floor is a 0.8 m gap
    cm = np.where(walk, 100, 0).astype(np.uint8)
    return {"origin": [0.0, 0.0], "cell": CELL, "w": W, "h": H, "radius": 0.25, "walkable": int(walk.sum()),
            "clearance": base64.b64encode(cm.tobytes()).decode()}


SCENE = {"walls": [{"x1": 0.5, "z1": 2.75, "x2": 7.5, "z2": 2.75, "height": 2.5, "openings": [[3.0, 4.0]]}],
         "objects": [], "ceiling_height": 2.5, "floor_extent": {"min": [0, 0], "max": [8, 10]}}


def test_regions_synthetic():
    nav = synthetic_nav()
    regs = autolabel.regions(nav, SCENE)
    assert len(regs) == 2, [r["area"] for r in regs]
    assert regs[0]["area"] > regs[1]["area"] and regs[0]["id"] == 1
    assert regs[0]["neighbours"] == [2] and regs[1]["neighbours"] == [1]
    assert regs[0]["doors"] and regs[1]["doors"], "the doorway is on both boundaries"
    assert regs == autolabel.regions(nav, SCENE), "deterministic"
    covered = sum(abs(zones.area(r["polygon"])) for r in regs)
    assert covered >= 0.8 * autolabel.walkable_area(nav)
    assert autolabel.iou(regs[0]["polygon"], regs[0]["polygon"]) > 0.99
    assert autolabel.iou(regs[0]["polygon"], regs[1]["polygon"]) < 0.05
    assert autolabel.snap_walkable(nav, 4.0, 6.0) is not None
    assert autolabel.snap_walkable(nav, 4.0, 9.9, 0.5) is None


def test_regions_default_model():
    d = Path(__file__).resolve().parent.parent / "outputs" / "default_model"
    if not (d / "nav.json").exists():
        print("skip  default_model not present")
        return
    nav, sc = autolabel.load(d)
    regs = autolabel.regions(nav, sc)
    assert 2 <= len(regs) <= 6, len(regs)
    for r in regs:
        assert len(r["polygon"]) >= 3 and zones.area(r["polygon"]) > 0
        assert not zones.self_intersects(r["polygon"]) and r["area"] >= autolabel.MIN_AREA
        assert zones.contains(r["polygon"], *r["label_point"])
    assert sum(zones.area(r["polygon"]) for r in regs) >= 0.8 * autolabel.walkable_area(nav)


def test_parse_json():
    assert llm.parse_json('```json\n{"a": 1}\n```') == {"a": 1}
    assert llm.parse_json('Sure! {"a": 1} hope it helps') == {"a": 1}
    try:
        llm.parse_json("no json here")
    except llm.LabelError:
        pass
    else:
        raise AssertionError("bad JSON accepted")


def test_provider_format_fallback():
    """json_schema is tried first, then json_object, then no response_format; images go as image_url data URLs."""
    seen = []

    def fake_post(url, key, body):
        seen.append(body.get("response_format", {}).get("type"))
        assert url == "https://example.test/v1/chat/completions" and key == "k"
        parts = body["messages"][0]["content"]
        assert parts[0]["type"] == "text" and any(p["type"] == "image_url" and p["image_url"]["url"].startswith("data:image/jpeg")
                                                  for p in parts)
        if len(seen) < 3:
            raise llm._Http(400, "response_format unsupported")
        return {"choices": [{"message": {"content": '```json\n{"regions": [], "places": []}\n```'}}]}

    old = llm._post
    llm._post = fake_post
    os.environ.update(LABEL_API_KEY="k", LABEL_API_BASE="https://example.test/v1/", LABEL_PROVIDER="")
    try:
        msgs = llm.build_messages([{"name": "top", "caption": "plan", "data": "data:image/jpeg;base64,AAAA"}],
                                  "id | area", [{"name": "Main hall", "note": "big"}], {"width": 10, "height": 10})
        assert llm.complete(msgs) == {"regions": [], "places": []}
        assert seen == ["json_schema", "json_object", None], seen
        llm._post = lambda *a: (_ for _ in ()).throw(llm._Http(429, "slow down"))
        try:
            llm.complete(msgs)
        except llm.LabelError as e:
            assert e.status == 429 and "minute" in str(e)
        else:
            raise AssertionError("429 not reported")
        llm._post = lambda *a: (_ for _ in ()).throw(llm._Http(429, "slow", {"Retry-After": "42"}))
        try:
            llm.complete(msgs)
        except llm.LabelError as e:
            assert "42" in str(e), str(e)
        os.environ["LABEL_API_KEY"] = ""
        try:
            llm.complete(msgs)
        except llm.LabelError as e:
            assert "API key" in str(e)
        else:
            raise AssertionError("missing key not reported")
    finally:
        llm._post = old


def test_endpoint_fake():
    os.environ.update(ADMIN_PASSWORD="test-pw", LABEL_PROVIDER="fake")
    import server
    from fastapi.testclient import TestClient
    with tempfile.TemporaryDirectory() as tmp:
        server.OUTPUTS = Path(tmp)
        d = Path(tmp) / "s"
        d.mkdir()
        (d / "scene.json").write_text(json.dumps(SCENE))
        (d / "nav.json").write_text(json.dumps(synthetic_nav()))
        server.jobs["s"] = {"id": "s", "status": "done", "name": "s"}
        c = TestClient(server.app, headers={"X-Trailo": "1"})
        assert c.post("/api/admin/scans/s/autolabel", json={}).status_code == 401
        assert c.post("/api/admin/login", json={"password": "test-pw"}).status_code == 200
        regs = c.get("/api/admin/scans/s/regions").json()
        assert len(regs["regions"]) == 2 and regs["max_images"] == 4
        body = {"images": [], "mapping": {"origin": [0, 0], "mpp": 0.01, "width": 800, "height": 1000}, "labels": []}
        r = c.post("/api/admin/scans/s/autolabel", json=body)
        assert r.status_code == 200, r.text
        props = r.json()["proposals"]
        zs = {p["name"]: p for p in props if p["kind"] == "zone"}
        assert set(zs) == {"Main hall", "Corridor"}, zs.keys()
        assert zs["Main hall"]["region"] == 1 and zs["Corridor"]["region"] == 2
        assert all(p["confidence"] >= 0.4 and p["polygon"] for p in zs.values())
        assert r.json()["dropped"] >= 1 and not [p for p in props if p["kind"] == "place"], \
            "the door the model found is already a place (the wall opening), so it is deduped"
        assert not (d / "pois.json").exists(), "proposals are not saved"
        # an existing zone over the hall removes its proposal
        c.post("/api/scans/s/pois", json={"name": "Hall", "category": "hall", "kind": "zone",
                                          "polygon": zs["Main hall"]["polygon"]})
        names = {p["name"] for p in c.post("/api/admin/scans/s/autolabel", json=body).json()["proposals"] if p["kind"] == "zone"}
        assert names == {"Corridor"}, names
        # accepting goes through the normal POI API with source "ai"
        a = c.post("/api/scans/s/pois", json={"name": "Corridor", "category": "corridor", "kind": "zone",
                                              "polygon": zs["Corridor"]["polygon"], "source": "ai"})
        assert a.json()["source"] == "ai"
        del server.jobs["s"]


if __name__ == "__main__":
    test_regions_synthetic()
    test_regions_default_model()
    test_parse_json()
    test_provider_format_fallback()
    test_endpoint_fake()
    print("ok  autolabel regions, provider and endpoint")
