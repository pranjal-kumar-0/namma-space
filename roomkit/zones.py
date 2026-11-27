"""Zones: named floor areas (rooms, halls, corridors) stored with the points of interest as plan polygons.

A zone is {id, name, category, kind: "zone", polygon: [[x, z], ...], aliases, pos} where pos is a label point
inside the polygon. Pure functions, no server imports, so they can be tested on their own."""

import math

MAX_POINTS = 64
MIN_AREA = 0.25           # m2; anything smaller is a mis-click, not a room
MAX_COORD = 1000.0        # metres from the scan origin


def area(poly: list[list[float]]) -> float:
    """Signed shoelace area in m2 (positive when the points run anticlockwise in x/z)."""
    return sum(poly[i - 1][0] * p[1] - p[0] * poly[i - 1][1] for i, p in enumerate(poly)) / 2


def _cross(o, a, b) -> float:
    return (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0])


def _segments_cross(a, b, c, d) -> bool:
    """Proper or touching intersection of segments ab and cd."""
    d1, d2, d3, d4 = _cross(c, d, a), _cross(c, d, b), _cross(a, b, c), _cross(a, b, d)
    if ((d1 > 0) != (d2 > 0)) and ((d3 > 0) != (d4 > 0)) and d1 and d2 and d3 and d4:
        return True
    on = lambda p, q, r: min(p[0], q[0]) - 1e-9 <= r[0] <= max(p[0], q[0]) + 1e-9 and \
        min(p[1], q[1]) - 1e-9 <= r[1] <= max(p[1], q[1]) + 1e-9
    return (abs(d1) < 1e-12 and on(c, d, a)) or (abs(d2) < 1e-12 and on(c, d, b)) or \
        (abs(d3) < 1e-12 and on(a, b, c)) or (abs(d4) < 1e-12 and on(a, b, d))


def self_intersects(poly: list[list[float]]) -> bool:
    n = len(poly)
    for i in range(n):
        a, b = poly[i], poly[(i + 1) % n]
        for j in range(i + 2, n):
            if i == 0 and j == n - 1:
                continue                                  # neighbours share the closing vertex
            if _segments_cross(a, b, poly[j], poly[(j + 1) % n]):
                return True
    return False


def contains(poly: list[list[float]], x: float, z: float) -> bool:
    inside = False
    for i, (ax, az) in enumerate(poly):
        bx, bz = poly[i - 1]
        if (az > z) != (bz > z) and x < (bx - ax) * (z - az) / (bz - az) + ax:
            inside = not inside
    return inside


def label_point(poly: list[list[float]]) -> list[float]:
    """Area centroid, or (for an L or U shape whose centroid falls outside) the interior sample furthest from
    the edges."""
    a = area(poly)
    cx = sum((p[0] + q[0]) * (p[0] * q[1] - q[0] * p[1]) for p, q in zip(poly, poly[1:] + poly[:1])) / (6 * a)
    cz = sum((p[1] + q[1]) * (p[0] * q[1] - q[0] * p[1]) for p, q in zip(poly, poly[1:] + poly[:1])) / (6 * a)
    if contains(poly, cx, cz):
        return [cx, cz]
    xs, zs = [p[0] for p in poly], [p[1] for p in poly]
    best, bd = [sum(xs) / len(xs), sum(zs) / len(zs)], -1.0
    for i in range(1, 24):
        for j in range(1, 24):
            x = min(xs) + (max(xs) - min(xs)) * i / 24
            z = min(zs) + (max(zs) - min(zs)) * j / 24
            if not contains(poly, x, z):
                continue
            d = min(_seg_dist(x, z, poly[k - 1], poly[k]) for k in range(len(poly)))
            if d > bd:
                best, bd = [x, z], d
    return best


def _seg_dist(x, z, a, b) -> float:
    dx, dz = b[0] - a[0], b[1] - a[1]
    t = max(0.0, min(1.0, ((x - a[0]) * dx + (z - a[1]) * dz) / (dx * dx + dz * dz or 1)))
    return math.hypot(a[0] + t * dx - x, a[1] + t * dz - z)


def clean_polygon(raw) -> list[list[float]]:
    """Validate a zone outline from the client and return it rounded to millimetres, anticlockwise, without
    repeated or collinear points. Raises ValueError with a message fit for the user."""
    if not isinstance(raw, list) or not all(isinstance(p, (list, tuple)) and len(p) == 2 for p in raw):
        raise ValueError("A zone outline is a list of [x, z] corners.")
    try:
        pts = [[round(float(x), 3), round(float(z), 3)] for x, z in raw]
    except (TypeError, ValueError):
        raise ValueError("Zone corners must be numbers.") from None
    if not all(math.isfinite(v) and abs(v) <= MAX_COORD for p in pts for v in p):
        raise ValueError("A zone corner is out of range.")
    out = []
    for p in pts:                                         # drop repeats (a double-click adds the same corner twice)
        if not out or math.hypot(p[0] - out[-1][0], p[1] - out[-1][1]) > 0.01:
            out.append(p)
    if len(out) > 1 and math.hypot(out[0][0] - out[-1][0], out[0][1] - out[-1][1]) <= 0.01:
        out.pop()                                         # closed explicitly by repeating the first corner
    i = 0
    while len(out) > 3 and i < len(out):                  # straight-through corners add nothing
        a, b, c = out[i - 1], out[i], out[(i + 1) % len(out)]
        if abs(_cross(a, b, c)) < 1e-6:
            out.pop(i)
        else:
            i += 1
    if len(out) < 3:
        raise ValueError("A zone needs at least 3 corners.")
    if len(out) > MAX_POINTS:
        raise ValueError(f"A zone can have at most {MAX_POINTS} corners.")
    if self_intersects(out):
        raise ValueError("The zone outline crosses itself. Redraw it going round the edge once.")
    a = area(out)
    if abs(a) < MIN_AREA:
        raise ValueError("That zone is too small. Draw it around the whole area.")
    return out if a > 0 else out[::-1]
