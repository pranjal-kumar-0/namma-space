"""Hand edits to the walkable grid: open a closed door, block an area.

Run:  .venv/bin/python tests/test_nav_edits.py"""

import sys
from pathlib import Path

import numpy as np
from scipy import ndimage as ndi

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from roomkit.nav import build_nav, clamp_width, decode  # noqa: E402

CEIL = 2.6
rng = np.random.default_rng(1)


def plane(n, x, y, z):
    pick = lambda r: rng.uniform(*r, n) if isinstance(r, tuple) else np.full(n, r)
    return np.stack([pick(x), pick(y), pick(z)], 1)


def scene():
    """Two 4x4 rooms split by a solid wall at x = 4 (a closed door), no opening recorded."""
    pts = [plane(60_000, (0, 8), (-0.01, 0.01), (0, 4)), plane(8_000, 0, (0, CEIL), (0, 4)), plane(8_000, 8, (0, CEIL), (0, 4)),
           plane(16_000, (0, 8), (0, CEIL), 0), plane(16_000, (0, 8), (0, CEIL), 4), plane(14_000, 4, (0, CEIL), (0, 4))]
    P = np.concatenate(pts).astype(np.float32)
    walls = [dict(zip(("x1", "z1", "x2", "z2", "height"), map(float, (*s, CEIL))))
             for s in [(0, 0, 8, 0), (8, 0, 8, 4), (8, 4, 0, 4), (0, 4, 0, 0), (4, 0, 4, 4)]]
    return P, walls


def comps(nav):
    c = decode(nav)
    lab, n = ndi.label(c > 0, np.ones((3, 3)))
    cell, (x0, z0) = nav["cell"], nav["origin"]
    at = lambda x, z: int(lab[int((z - z0) / cell), int((x - x0) / cell)])
    return c, at


def main():
    P, walls = scene()
    ext = {"min": [0, 0], "max": [8, 4]}
    base = build_nav(P, walls, CEIL, ext)
    c, at = comps(base)
    assert at(2, 2) == 0 or at(6, 2) == 0, "the closed door should leave one room unreachable"

    same = build_nav(P, walls, CEIL, ext, edits={"open": [], "block": []})
    assert same["clearance"] == base["clearance"], "empty edits must not change the grid"

    opened = build_nav(P, walls, CEIL, ext, edits={"open": [{"id": "o", "a": [3.0, 2.0], "b": [5.0, 2.0], "width": 1.0}], "block": []})
    c, at = comps(opened)
    assert at(2, 2) > 0 and at(2, 2) == at(6, 2) == at(4, 2), "open segment should join both rooms"
    assert at(4, 0.8) == 0, "the rest of the wall stays solid"
    assert opened["walkable"] > base["walkable"]

    blk = {"open": [{"id": "o", "a": [3.0, 2.0], "b": [5.0, 2.0], "width": 1.0}],
           "block": [{"id": "b", "polygon": [[5.5, 0.5], [7.0, 0.5], [7.0, 3.5], [5.5, 3.5]]}]}
    nb = build_nav(P, walls, CEIL, ext, edits=blk)
    c, at = comps(nb)
    assert at(6.2, 2) == 0 and at(2, 2) > 0, "block polygon cells are not walkable"
    assert nb["walkable"] < opened["walkable"]

    assert clamp_width(0.1) == 0.4 and clamp_width(9) == 3.0 and clamp_width("x") == 1.0
    print("ok  nav edits")


if __name__ == "__main__":
    main()
