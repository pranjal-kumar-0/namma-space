"""Floors on several levels: a room with a 0.45 m stage reached by three steps, and a step-free ledge.

Run:  .venv/bin/python tests/test_levels.py"""

import base64
import sys
from pathlib import Path

import numpy as np
from scipy import ndimage as ndi

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from roomkit.nav import build_nav, decode  # noqa: E402

CEIL = 3.0
rng = np.random.default_rng(1)


def box(n, x, y, z):
    pick = lambda r: rng.uniform(*r, n) if isinstance(r, tuple) else np.full(n, r)
    return np.stack([pick(x), pick(y), pick(z)], 1)


def scene():
    """Floor at 0 for x < 5, stage at 0.45 for x > 6. Steps 0.15 m tall, 0.33 m deep, fill z 0..1.5; the rest
    of the stage front (z 1.5..6) is a sheer 0.45 m drop."""
    pts = [box(40_000, (0, 5), 0, (0, 6)), box(30_000, (6, 9), 0.45, (0, 6))]
    for k in range(3):
        x0 = 5 + k / 3
        pts.append(box(1_500, (x0, x0 + 1 / 3), 0.15 * (k + 1) if k < 2 else 0.45, (0, 1.5)))
        pts.append(box(300, x0, (0.15 * k, 0.15 * (k + 1)), (0, 1.5)))           # riser
    pts += [box(6_000, (5, 6), 0, (1.5, 6)), box(3_000, 6, (0, 0.45), (1.5, 6))]  # sheer stage front
    for x, z in ((0, None), (9, None)):
        pts.append(box(6_000, x, (0, CEIL), (0, 6)))
    pts += [box(9_000, (0, 9), (0, CEIL), 0), box(9_000, (0, 9), (0, CEIL), 6)]
    return np.concatenate(pts).astype(np.float32)


def main():
    P = scene()
    walls = [dict(zip(("x1", "z1", "x2", "z2", "height"), map(float, (*s, CEIL))))
             for s in [(0, 0, 9, 0), (9, 0, 9, 6), (9, 6, 0, 6), (0, 6, 0, 0)]]
    nav = build_nav(P, walls, CEIL, {"min": [0, 0], "max": [9, 6]})
    assert "height" in nav, "a scan with a stage should get per-cell heights"
    c = decode(nav)
    hcm = np.frombuffer(base64.b64decode(nav["height"]), "<i2").reshape(nav["h"], nav["w"])
    cell, (x0, z0) = nav["cell"], nav["origin"]
    ij = lambda x, z: (int((z - z0) / cell), int((x - x0) / cell))
    assert c[ij(2.5, 3)] > 0 and c[ij(7.5, 3)] > 0, "floor and stage should both be walkable"
    assert abs(hcm[ij(2.5, 3)]) <= 3 and abs(hcm[ij(7.5, 3)] - 45) <= 3, "heights should be 0 and 45 cm"
    assert c[ij(5.5, 0.75)] > 0, "the steps should be walkable"
    assert c[ij(6.0, 4)] == 0, "the sheer stage front should block"
    lab, _ = ndi.label(c > 0, np.ones((3, 3)))
    assert lab[ij(2.5, 3)] == lab[ij(7.5, 3)], "the steps should join the floor to the stage"

    flat = [p for p in P if p[0] < 5]
    nav2 = build_nav(np.array(flat, np.float32), walls, CEIL, {"min": [0, 0], "max": [5, 6]})
    assert "height" not in nav2, "a flat room keeps the single-floor grid"
    print(f"ok  {nav['walkable'] * cell ** 2:.1f} m2 walkable on two levels")


if __name__ == "__main__":
    main()
