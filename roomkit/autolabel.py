"""Region proposals for auto-labelling: split the walkable floor into rooms, geometry only.

Rooms are the connected parts of the floor that are at least NARROW wide; passages narrower than that are
doorways and cut one room from the next. Each core is then grown back out to the walls, one cell at a
time, so the doorway cells go to the nearer room. Wide openings leave the cores joined, so an open plan hall
stays one region. Pure functions: nothing here touches the server or a model.

    python -m roomkit.autolabel outputs/<id>"""

import json
import math
import sys
from pathlib import Path

import cv2
import numpy as np
from scipy import ndimage as ndi

from . import nav as navmod
from . import zones

NARROW = 1.2            # m. A passage narrower than this is a doorway, not part of a room
MIN_AREA = 2.0          # m2. Smaller regions are dropped
SIMPLIFY = 0.1          # m. approxPolyDP tolerance for outlines
DOOR_REACH = 0.9        # m. a doorway counts for a region when it lies this close to it


def _walk_mask(nav: dict) -> np.ndarray:
    return navmod.decode(nav) > 0


def region_masks(nav: dict) -> tuple[np.ndarray, int]:
    """Label image (0 = not walkable, 1..n = regions, largest first) and n."""
    walk = _walk_mask(nav)
    cell = nav["cell"]
    pad = np.pad(walk, 1)
    d = ndi.distance_transform_edt(pad)[1:-1, 1:-1] * cell + nav.get("radius", navmod.RADIUS)
    d = np.where(walk, d, 0)
    core, n = ndi.label(d >= NARROW / 2, np.ones((3, 3)))
    comp, nc = ndi.label(walk, np.ones((3, 3)))
    for c in range(1, nc + 1):                    # a floor piece with no wide part (a thin corridor) is a room too
        m = comp == c
        if not core[m].any():
            n += 1
            core[m & (d >= d[m].max() - 1e-6)] = n
    if n == 0:
        return np.zeros(walk.shape, np.int32), 0
    lab = core.astype(np.int32)                   # grow each core over the floor, one cell per round
    while True:
        grown = ndi.grey_dilation(lab, size=(3, 3))
        new = (lab == 0) & walk & (grown > 0)
        if not new.any():
            break
        lab[new] = grown[new]
    areas = np.bincount(lab.ravel(), minlength=n + 1) * cell * cell
    keep = [i for i in np.argsort(-areas[1:]) + 1 if areas[i] >= MIN_AREA]
    out = np.zeros_like(lab)
    for new, old in enumerate(keep, 1):
        out[lab == old] = new
    return out, len(keep)


def _outline(mask: np.ndarray, origin, cell) -> list[list[float]] | None:
    m = cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    cs, _ = cv2.findContours(m, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
    if not cs:
        return None
    c = max(cs, key=cv2.contourArea)
    for eps in (SIMPLIFY / cell, SIMPLIFY / cell * 0.5, SIMPLIFY / cell * 2, None):
        pts = cv2.convexHull(c) if eps is None else cv2.approxPolyDP(c, eps, True)
        poly = [[origin[0] + (x + 0.5) * cell, origin[1] + (y + 0.5) * cell] for x, y in pts.reshape(-1, 2)]
        try:
            return zones.clean_polygon(poly)
        except ValueError:
            continue
    return None


def _doors(scene: dict | None) -> list[list[float]]:
    out = []
    for w in (scene or {}).get("walls", []):
        L = math.hypot(w["x2"] - w["x1"], w["z2"] - w["z1"]) or 1.0
        for t0, t1 in w.get("openings") or []:
            t = (t0 + t1) / 2 / L
            out.append([w["x1"] + (w["x2"] - w["x1"]) * t, w["z1"] + (w["z2"] - w["z1"]) * t])
    return out


def regions(nav: dict, scene: dict | None = None) -> list[dict]:
    """Rooms of the walkable floor, largest first, ids 1..n. Deterministic for a given nav grid."""
    lab, n = region_masks(nav)
    cell, origin = nav["cell"], nav["origin"]
    doors = _doors(scene)
    out = []
    for i in range(1, n + 1):
        m = lab == i
        poly = _outline(m, origin, cell)
        if poly is None:
            continue
        ys, xs = np.nonzero(m)
        pts = np.stack([xs, ys], 1).astype(np.float32)
        (cx, cz), (w, h), ang = cv2.minAreaRect(pts)
        w, h = sorted([w * cell, h * cell], reverse=True)
        near = ndi.binary_dilation(m, iterations=3)
        nbrs = sorted(int(v) for v in np.unique(lab[near]) if v not in (0, i))
        reach = ndi.distance_transform_edt(~m) * cell
        dpos = []
        for x, z in doors:
            ix, iz = int((x - origin[0]) / cell), int((z - origin[1]) / cell)
            if 0 <= ix < m.shape[1] and 0 <= iz < m.shape[0] and reach[iz, ix] <= DOOR_REACH:
                dpos.append([round(x, 2), round(z, 2)])
        # long axis as a direction in the floor plane (x, z), unit length
        pc = np.cov(np.stack([xs, ys]).astype(float))
        ev, evec = np.linalg.eigh(pc)
        axis = evec[:, 1] / (np.linalg.norm(evec[:, 1]) or 1)
        out.append({"id": len(out) + 1, "area": round(float(m.sum()) * cell * cell, 2),
                    "size": [round(w, 2), round(h, 2)], "polygon": poly,
                    "label_point": [round(v, 3) for v in zones.label_point(poly)],
                    "axis": [round(float(axis[0]), 3), round(float(axis[1]), 3)],
                    "neighbours": nbrs, "doors": dpos, "_old": i})
    remap = {r["_old"]: r["id"] for r in out}
    for r in out:
        r["neighbours"] = sorted({remap[v] for v in r["neighbours"] if v in remap})
        del r["_old"]
    return out


def iou(a: list[list[float]], b: list[list[float]], res: float = 0.1) -> float:
    """Overlap of two plan polygons (intersection over union), by rasterising both at `res` metres."""
    pts = np.array(a + b)
    lo = pts.min(0)
    size = np.ceil((pts.max(0) - lo) / res).astype(int) + 2

    def fill(poly):
        m = np.zeros((size[1], size[0]), np.uint8)
        cv2.fillPoly(m, [np.round((np.array(poly) - lo) / res).astype(np.int32)], 1)
        return m.astype(bool)

    ma, mb = fill(a), fill(b)
    union = (ma | mb).sum()
    return float((ma & mb).sum() / union) if union else 0.0


def snap_walkable(nav: dict, x: float, z: float, reach: float = 1.5):
    """The nearest walkable cell centre within `reach` metres of (x, z), or None."""
    walk, cell, (ox, oz) = _walk_mask(nav), nav["cell"], nav["origin"]
    ix, iz = int(round((x - ox) / cell - 0.5)), int(round((z - oz) / cell - 0.5))
    r = int(reach / cell)
    best = None
    for dz in range(-r, r + 1):
        for dx in range(-r, r + 1):
            jx, jz = ix + dx, iz + dz
            if 0 <= jx < walk.shape[1] and 0 <= jz < walk.shape[0] and walk[jz, jx]:
                d = math.hypot(dx, dz) * cell
                if d <= reach and (best is None or d < best[0]):
                    best = (d, jx, jz)
    return None if best is None else (round(ox + (best[1] + 0.5) * cell, 3), round(oz + (best[2] + 0.5) * cell, 3))


def region_table(regs: list[dict]) -> str:
    rows = ["id | area m2 | size m (long x short) | neighbours | doorways"]
    for r in regs:
        rows.append(f"{r['id']} | {r['area']:.1f} | {r['size'][0]:.1f} x {r['size'][1]:.1f} | "
                    f"{', '.join(map(str, r['neighbours'])) or 'none'} | {len(r['doors'])}")
    return "\n".join(rows)


def walkable_area(nav: dict) -> float:
    return float(_walk_mask(nav).sum()) * nav["cell"] ** 2


def load(scan_dir: Path) -> tuple[dict, dict | None]:
    scan_dir = Path(scan_dir)
    nav = json.loads((scan_dir / "nav.json").read_text())
    sc = scan_dir / "scene.json"
    return nav, json.loads(sc.read_text()) if sc.exists() else None


if __name__ == "__main__":
    nav, sc = load(Path(sys.argv[1]))
    print(region_table(regions(nav, sc)))
