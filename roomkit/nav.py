"""Walkable floor grid for navigation.

Floor points mark where floor was seen; anything at body height (furniture, scanned walls) blocks; the
detected walls are rasterised as solid except at their doorways, which seals gaps in the scan. The
distance to the nearest blocked cell (clearance) is stored per cell so the browser can keep paths in the
middle of gaps. Rebuild for an existing scan with:  python -m roomkit.nav outputs/<id>"""

import base64
import json
import sys
import time
from pathlib import Path

import numpy as np
from scipy import ndimage as ndi

CELL = 0.05
PAD = 0.5
RADIUS = 0.25              # body radius: walkable if the nearest obstacle is at least this far
DOOR_RADIUS = 0.15         # doorways: the slim walk-mode body; scanned door leaves often stand half open
FLOOR_Y = 0.06
BODY = (0.15, 1.9)
STEP = 0.25                # the biggest rise between floor levels you can step up (stairs, seating tiers)
LEVELS = 0.1               # floors spanning more height than this are stored with per-cell heights


def _segment_cells(a, b, origin, cell):
    n = max(2, int(np.ceil(np.linalg.norm(b - a) / (cell / 2))) + 1)
    p = a + (b - a) * np.linspace(0, 1, n)[:, None]
    return np.floor((p - origin) / cell).astype(int)


def _floor_height(P, ij, inb, W, H, tile=10):
    """Local floor height under every point. LiDAR floors sag and tilt by several cm across a big room,
    more than the floor band, so measure it per 0.5 m tile and fill unseen tiles from their neighbours."""
    low = inb & (np.abs(P[:, 1]) < 0.2)
    t = ij[low] // tile
    tw, th = W // tile + 1, H // tile + 1
    k = t[:, 1] * tw + t[:, 0]
    n = np.bincount(k, minlength=tw * th)
    order = np.lexsort((P[low, 1], k))                 # per tile, sorted by height: take the 30th percentile
    start = np.r_[0, np.cumsum(n)[:-1]]
    hgt = np.full(tw * th, np.nan)
    ok = n >= 10
    hgt[ok] = P[low, 1][order][start[ok] + (n[ok] * 3) // 10]
    hgt = hgt.reshape(th, tw)
    idx = ndi.distance_transform_edt(np.isnan(hgt), return_distances=False, return_indices=True)
    hgt = ndi.uniform_filter(hgt[tuple(idx)], 3) if ok.any() else np.zeros((th, tw))
    return hgt[np.clip(ij[:, 1] // tile, 0, th - 1), np.clip(ij[:, 0] // tile, 0, tw - 1)]


def _ground(P, ij, inb, W, H, top, tile=2):
    """(H, W) height of the lowest surface under each cell, for floors on several levels (a stage, stepped
    seating). Per 10 cm tile it is a low percentile of the points below `top`; a 3x3 median keeps the edges of
    steps sharp while dropping stray points, and unseen tiles copy their nearest neighbour."""
    m = inb & (P[:, 1] < top) & (P[:, 1] > -0.5)
    t = ij[m] // tile
    tw, th = (W + tile - 1) // tile, (H + tile - 1) // tile
    k = t[:, 1] * tw + t[:, 0]
    n = np.bincount(k, minlength=tw * th)
    order = np.lexsort((P[m, 1], k))
    start = np.r_[0, np.cumsum(n)[:-1]]
    g = np.full(tw * th, np.nan)
    ok = n >= 3
    g[ok] = P[m, 1][order][start[ok] + n[ok] // 20]   # 5th percentile
    g = g.reshape(th, tw)
    if not ok.any():
        return np.zeros((H, W))
    idx = ndi.distance_transform_edt(np.isnan(g), return_distances=False, return_indices=True)
    g = ndi.median_filter(g[tuple(idx)], 3)
    return np.repeat(np.repeat(g, tile, 0), tile, 1)[:H, :W]


OPEN_WIDTH = (0.4, 3.0)    # metres across a hand-opened doorway
OPEN_EXTEND = 0.5          # the strip runs this far past both clicked points


def clamp_width(w) -> float:
    try:
        w = float(w)
    except (TypeError, ValueError):
        w = 1.0
    return min(OPEN_WIDTH[1], max(OPEN_WIDTH[0], w if np.isfinite(w) else 1.0))


def edit_masks(edits: dict, origin, cell: float, W: int, H: int) -> tuple[np.ndarray, np.ndarray]:
    """Boolean (H, W) masks of hand edits. An "open" item is a segment a to b walked through the closed door:
    cells within width/2 of it, plus 0.5 m past both ends, become doorway. A "block" item is a polygon."""
    from .zones import contains
    xs = origin[0] + (np.arange(W) + 0.5) * cell
    zs = origin[1] + (np.arange(H) + 0.5) * cell
    X, Z = np.meshgrid(xs, zs)
    opened = np.zeros((H, W), bool)
    for o in edits.get("open") or []:
        a, b = np.asarray(o["a"], float), np.asarray(o["b"], float)
        d = b - a
        L = float(np.hypot(*d))
        u = d / L if L > 1e-6 else np.array([1.0, 0.0])
        s = (X - a[0]) * u[0] + (Z - a[1]) * u[1]
        t = (X - a[0]) * -u[1] + (Z - a[1]) * u[0]
        opened |= (np.abs(t) <= clamp_width(o.get("width", 1.0)) / 2) & (s >= -OPEN_EXTEND) & (s <= L + OPEN_EXTEND)
    blocked = np.zeros((H, W), bool)
    for bl in edits.get("block") or []:
        poly = bl["polygon"]
        px, pz = [p[0] for p in poly], [p[1] for p in poly]
        i0, i1 = max(0, int((min(px) - origin[0]) / cell)), min(W, int((max(px) - origin[0]) / cell) + 2)
        j0, j1 = max(0, int((min(pz) - origin[1]) / cell)), min(H, int((max(pz) - origin[1]) / cell) + 2)
        for j in range(j0, j1):
            for i in range(i0, i1):
                if contains(poly, xs[i], zs[j]):
                    blocked[j, i] = True
    return opened, blocked


def build_nav(P: np.ndarray, walls: list[dict], ceiling: float, floor_extent: dict,
              cell: float = CELL, radius: float = RADIUS, door_radius: float = DOOR_RADIUS,
              edits: dict | None = None, levels: bool | None = None) -> dict:
    """levels: follow floors at several heights. None tries both and keeps the multi-level grid only when it
    finds clearly more floor (a stage, stepped seating); flat rooms keep the single-floor grid."""
    if levels is None:
        flat = build_nav(P, walls, ceiling, floor_extent, cell, radius, door_radius, edits, False)
        multi = build_nav(P, walls, ceiling, floor_extent, cell, radius, door_radius, edits, True)
        gain = multi["walkable"] - flat["walkable"]
        return multi if "height" in multi and gain > 0.25 * flat["walkable"] and gain * cell ** 2 > 2 else flat
    origin = np.asarray(floor_extent["min"], float) - PAD
    W, H = (np.ceil((np.asarray(floor_extent["max"], float) + PAD - origin) / cell)).astype(int)
    ij = np.floor((P[:, [0, 2]] - origin) / cell).astype(int)
    inb = (ij[:, 0] >= 0) & (ij[:, 0] < W) & (ij[:, 1] >= 0) & (ij[:, 1] < H)
    jj, ii = np.clip(ij[:, 1], 0, H - 1), np.clip(ij[:, 0], 0, W - 1)
    top = ceiling - 0.1
    if levels:
        # floors on several levels: heights come from the cell's own column, obstacles are measured from the
        # highest floor nearby (so the face of a step does not block the step above it), and a rise steeper
        # than STEP between neighbouring 10 cm tiles is a ledge you cannot walk over
        ground = _ground(P, ij, inb, W, H, top - BODY[0])
        y = P[:, 1] - ground[jj, ii]
        y_hi = P[:, 1] - ndi.maximum_filter(ground, 7)[jj, ii]
        k = int(round(0.15 / cell))
        ledge = ndi.maximum_filter(ground, k) - ndi.minimum_filter(ground, k) > STEP
        # stairs, ramps and stepped seating are narrow (railings, legroom between rows) and people squeeze
        # through: use the slim body anywhere within 0.75 m of a change in floor level
        k = int(round(1.5 / cell))
        sloped = ndi.maximum_filter(ground, k) - ndi.minimum_filter(ground, k) > 0.05
    else:
        y = y_hi = P[:, 1] - _floor_height(P, ij, inb, W, H)
        ground, ledge = None, np.zeros((H, W), bool)
        sloped = ledge

    def count(m):
        m = m & inb
        return np.bincount(ij[m, 1] * W + ij[m, 0], minlength=W * H).reshape(H, W)

    # sampled clouds are sparse at 5 cm, so floor evidence is pooled over the 3x3 neighbourhood
    floor = ndi.uniform_filter(count(np.abs(y) < FLOOR_Y).astype(np.float32), 3) * 9 >= 2
    floor = ndi.binary_fill_holes(ndi.binary_closing(floor, np.ones((5, 5)), iterations=2))
    pad = int(PAD / cell)
    if floor[pad:-pad, pad:-pad].mean() < 0.3:     # video scans barely see the floor: trust its extent
        floor[pad:-pad, pad:-pad] = True
    solid = count((y_hi > BODY[0]) & (y < BODY[1]) & (P[:, 1] < top)) >= 3
    solid |= ledge

    wall = np.zeros((H, W), bool)
    door = np.zeros((H, W), bool)
    for w in walls:
        a, b = np.array([w["x1"], w["z1"]]), np.array([w["x2"], w["z2"]])
        L = float(np.linalg.norm(b - a)) or 1.0
        t = 0.0
        for o0, o1 in sorted(w.get("openings") or []) + [[L, L]]:
            if o0 > t:
                c = _segment_cells(a + (b - a) * t / L, a + (b - a) * o0 / L, origin, cell)
                c = c[(c[:, 0] >= 0) & (c[:, 0] < W) & (c[:, 1] >= 0) & (c[:, 1] < H)]
                wall[c[:, 1], c[:, 0]] = True
            if o1 > o0 and o0 < L:
                c = _segment_cells(a + (b - a) * o0 / L, a + (b - a) * o1 / L, origin, cell)
                c = c[(c[:, 0] >= 0) & (c[:, 0] < W) & (c[:, 1] >= 0) & (c[:, 1] < H)]
                door[c[:, 1], c[:, 0]] = True
            t = max(t, o1)
    wall = ndi.binary_dilation(wall)
    door = ndi.binary_dilation(door, iterations=int(round(0.3 / cell)))
    solid = solid.copy()
    opened = np.zeros((H, W), bool)
    blocked = np.zeros((H, W), bool)
    if edits:
        opened, blocked = edit_masks(edits, origin, cell, W, H)
        wall &= ~opened
        solid &= ~opened
        door |= opened
    floor |= door                                  # thresholds are often unscanned
    # grow obstacles a cell to catch thin legs, but not in doorways or between rows of tiered seats, where 5 cm
    # decides if you fit
    obst = np.where(door | sloped, solid, ndi.binary_dilation(solid, np.ones((3, 3))))

    free = floor & ~obst & ~wall & ~blocked
    clear = ndi.distance_transform_edt(free) * cell
    walk = free & ((clear >= radius) | ((door | sloped) & (clear >= door_radius)))
    lab, n = ndi.label(walk, np.ones((3, 3)))
    if n:
        walk = lab == np.argmax(np.bincount(lab.ravel())[1:]) + 1
    cm = np.where(walk, np.clip(np.round(clear * 100), 1, 255), 0).astype(np.uint8)
    out = {"origin": origin.round(4).tolist(), "cell": cell, "w": int(W), "h": int(H), "radius": radius,
           "walkable": int(walk.sum()), "clearance": base64.b64encode(cm.tobytes()).decode()}
    if ground is not None and walk.any():
        lo, hi = np.percentile(ground[walk], [2, 98])
        if hi - lo > LEVELS:
            # floor height in cm per cell (int16, same layout as clearance); off the walkable cells it copies
            # the nearest walkable one, so anything looked up just off the grid still sits on the floor
            idx = ndi.distance_transform_edt(~walk, return_distances=False, return_indices=True)
            hcm = np.round(ground[tuple(idx)] * 100).astype("<i2")
            out["height"] = base64.b64encode(hcm.tobytes()).decode()
    if edits and edits.get("open"):
        # the viewer's walk mode also collides with scene.json walls; it lets you through these strips
        out["openings"] = [{"a": list(o["a"]), "b": list(o["b"]), "width": clamp_width(o.get("width", 1.0)),
                            "extend": OPEN_EXTEND} for o in edits["open"]]
    return out


def decode(nav: dict) -> np.ndarray:
    """Clearance in cm as an (h, w) array, rows along +z."""
    return np.frombuffer(base64.b64decode(nav["clearance"]), np.uint8).reshape(nav["h"], nav["w"])


def read_points(path: Path) -> np.ndarray:
    buf = Path(path).read_bytes()
    n = int(np.frombuffer(buf, np.uint32, 1)[0])
    return np.frombuffer(buf, np.float32, n * 3, 4).reshape(n, 3)


def load_edits(out: Path) -> dict:
    f = Path(out) / "nav_edits.json"
    try:
        e = json.loads(f.read_text())
        return {"open": list(e.get("open") or []), "block": list(e.get("block") or [])}
    except (OSError, ValueError, AttributeError):
        return {"open": [], "block": []}


def rebuild(out: Path) -> dict:
    out = Path(out)
    sc = json.loads((out / "scene.json").read_text())
    e = load_edits(out)
    nav = build_nav(read_points(out / "points.bin"), sc["walls"], sc["ceiling_height"], sc["floor_extent"],
                    edits=e if e["open"] or e["block"] else None)
    (out / "nav.json").write_text(json.dumps(nav))
    return nav


if __name__ == "__main__":
    for d in sys.argv[1:] or ["-h"]:
        if not (Path(d) / "scene.json").exists():
            sys.exit("usage: python -m roomkit.nav outputs/<id> [...]")
        t0 = time.perf_counter()
        nav = rebuild(Path(d))
        print(f"{d}: {nav['w']}x{nav['h']} cells, {nav['walkable'] * nav['cell'] ** 2:.1f} m2 walkable, "
              f"{(time.perf_counter() - t0) * 1000:.0f} ms")
