"""Walkable grid on a synthetic two-room scan: a table in room A, a doorway into room B.

Run:  .venv/bin/python tests/test_nav.py"""

import sys
from pathlib import Path

import numpy as np
from scipy import ndimage as ndi

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from roomkit.nav import build_nav, decode  # noqa: E402
from roomkit.walls import find_openings    # noqa: E402

CEIL = 2.6
DOOR = (1.6, 2.6)          # z range of the doorway in the middle wall at x = 4
rng = np.random.default_rng(0)


def plane(n, x, y, z):
    """n random points in the axis box given by (lo, hi) ranges (a constant for a flat side)."""
    pick = lambda r: rng.uniform(*r, n) if isinstance(r, tuple) else np.full(n, r)
    return np.stack([pick(x), pick(y), pick(z)], 1)


def scene():
    pts = [plane(60_000, (0, 8), (-0.01, 0.01), (0, 4)),                  # floor of both rooms
           plane(8_000, 0, (0, CEIL), (0, 4)), plane(8_000, 8, (0, CEIL), (0, 4)),
           plane(16_000, (0, 8), (0, CEIL), 0), plane(16_000, (0, 8), (0, CEIL), 4)]
    mid = plane(12_000, 4, (0, CEIL), (0, 4))                                # middle wall with a doorway
    in_door = (mid[:, 2] > DOOR[0]) & (mid[:, 2] < DOOR[1]) & (mid[:, 1] < 2.05)
    pts.append(mid[~in_door])
    pts.append(plane(3_000, (1.5, 2.5), 0.75, (1.5, 2.5)))                   # table top
    for lx in (1.55, 2.45):
        for lz in (1.55, 2.45):
            pts.append(plane(300, (lx - 0.02, lx + 0.02), (0, 0.75), (lz - 0.02, lz + 0.02)))
    P = np.concatenate(pts).astype(np.float32)
    walls = [dict(zip(("x1", "z1", "x2", "z2", "height"), map(float, (*s, CEIL))))
             for s in [(0, 0, 8, 0), (8, 0, 8, 4), (8, 4, 0, 4), (0, 4, 0, 0), (4, 0, 4, 4)]]
    find_openings(P, walls, CEIL)
    return P, walls


def main():
    P, walls = scene()
    assert walls[4]["openings"], "doorway in the middle wall not found"
    nav = build_nav(P, walls, CEIL, {"min": [0, 0], "max": [8, 4]})
    c = decode(nav)
    cell, (x0, z0) = nav["cell"], nav["origin"]
    at = lambda x, z: c[int((z - z0) / cell), int((x - x0) / cell)]

    assert at(2.0, 2.0) == 0, "table centre should be blocked"
    assert at(1.6, 2.4) == 0, "table leg should be blocked"
    assert at(2.0, 0.6) > 0 and at(2.0, 3.4) > 0, "the room around the table should be walkable"
    assert at(4.0, 2.1) > 0, "doorway should be passable"
    assert at(4.0, 0.8) == 0 and at(4.0, 3.3) == 0, "wall beside the door should be blocked"
    assert at(0.1, 2.0) == 0, "cells against the outer wall are too tight to stand in"
    lab, _ = ndi.label(c > 0, np.ones((3, 3)))
    assert lab[int((2.0 - z0) / cell), int((1.0 - x0) / cell)] == lab[int((2.0 - z0) / cell), int((6.0 - x0) / cell)] > 0, \
        "no path from room A to room B"
    print(f"ok  {nav['w']}x{nav['h']} cells, {nav['walkable'] * cell ** 2:.1f} m2 walkable, "
          f"door at {walls[4]['openings']}")


if __name__ == "__main__":
    main()
