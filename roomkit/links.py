"""Doors between scans: two scans of neighbouring spaces joined so you can walk (and route) from one into the other.

A link (outputs/links.json) is {id, a, b, T, door}:
  T     {yaw_deg, x, z, y}  places scan b in scan a's frame:  a = R(yaw) b + (x, z), floor heights a = b + y,
        with R(yaw) (x, z) = (x cos - z sin, x sin + z cos)
  door  {at: [x, z], dir: [dx, dz], width}  the doorway in a's frame, dir pointing from a into b
Seen from b the same link is inverted (oriented()). T comes from where the admin put both scans on the map, or is
given exactly; the door is found where the two walkable areas come closest, or given exactly."""

import math

import numpy as np
from scipy.spatial import cKDTree

from .geo import scan_to_en
from .nav import decode

EARTH = 6378137.0
DOOR_WIDTH = 1.2
NEAR_M = 1.5               # how far from the admin's click the door is looked for


def rot(yaw_deg: float, x, z):
    c, s = math.cos(math.radians(yaw_deg)), math.sin(math.radians(yaw_deg))
    return x * c - z * s, x * s + z * c


def apply(T: dict, x, z):
    rx, rz = rot(T["yaw_deg"], x, z)
    return rx + T["x"], rz + T["z"]


def invert(T: dict) -> dict:
    ix, iz = rot(-T["yaw_deg"], -T["x"], -T["z"])
    return {"yaw_deg": -T["yaw_deg"], "x": ix, "z": iz, "y": -T.get("y", 0.0)}


def oriented(link: dict, scan: str) -> dict:
    """The link as seen from `scan`: T places the other scan in this one's frame, the door is in this frame and
    points into the other scan."""
    if link["a"] == scan:
        return {"id": link["id"], "other": link["b"], "T": link["T"], "door": link["door"]}
    T, d = invert(link["T"]), link["door"]
    at = apply(T, *d["at"])
    dx, dz = rot(T["yaw_deg"], *d["dir"])
    return {"id": link["id"], "other": link["a"], "T": T,
            "door": {"at": [at[0], at[1]], "dir": [-dx, -dz], "width": d["width"]}}


def from_geo(ga: dict, gb: dict) -> dict:
    """T from the two map placements (same convention as geo.py; scans are metric, so scale is ignored)."""
    east = math.radians(gb["lng"] - ga["lng"]) * EARTH * math.cos(math.radians(ga["lat"]))
    north = math.radians(gb["lat"] - ga["lat"]) * EARTH
    h = math.radians(ga["heading_deg"])
    c, s = math.cos(h), math.sin(h)
    # invert east = x c - z s, north = -x s - z c for b's origin in a's frame
    x, z = east * c - north * s, -east * s - north * c
    return {"yaw_deg": (gb["heading_deg"] - ga["heading_deg"] + 180) % 360 - 180, "x": x, "z": z, "y": 0.0}


def geo_for(ga: dict, T: dict) -> dict:
    """b's map placement implied by a's placement and T (so the map agrees with an exact link)."""
    e, n = scan_to_en(T["x"], T["z"], ga["heading_deg"])
    return {**ga, "lat": round(ga["lat"] + math.degrees(n / EARTH), 7),
            "lng": round(ga["lng"] + math.degrees(e / (EARTH * math.cos(math.radians(ga["lat"])))), 7),
            "heading_deg": round((ga["heading_deg"] + T["yaw_deg"]) % 360, 2)}


def _cells(nav: dict):
    """Centres (n, 2) of the walkable cells and their floor heights (n,)."""
    c = decode(nav)
    j, i = np.nonzero(c)
    xz = np.stack([nav["origin"][0] + (i + 0.5) * nav["cell"], nav["origin"][1] + (j + 0.5) * nav["cell"]], 1)
    if nav.get("height"):
        import base64
        h = np.frombuffer(base64.b64decode(nav["height"]), "<i2").reshape(nav["h"], nav["w"])[j, i] / 100.0
    else:
        h = np.zeros(len(i))
    return xz, h


def find_door(nav_a: dict, nav_b: dict, T: dict, width: float = DOOR_WIDTH, near=None) -> tuple[dict, float]:
    """The doorway where the walkable areas come closest, and the floor height step b -> a there. near [x, z]
    (in a's frame) looks only within NEAR_M of that point: a corridor running beside a room is about as close
    along its whole length, so the admin points at the door. Returns (door, y), the door pointing into b."""
    pa, ha = _cells(nav_a)
    if near is not None:
        keep = np.hypot(pa[:, 0] - near[0], pa[:, 1] - near[1]) < NEAR_M
        if not keep.any():
            raise ValueError("there is no walkable floor near that point")
        pa, ha = pa[keep], ha[keep]
    pb, hb = _cells(nav_b)
    if not len(pa) or not len(pb):
        raise ValueError("one of the scans has no walkable area")
    pb_a = np.stack(apply(T, pb[:, 0], pb[:, 1]), 1)
    d, k = cKDTree(pb_a).query(pa)
    i = int(np.argmin(d))
    if d[i] > 6:
        raise ValueError(f"the scans are {d[i]:.0f} m apart on the map; place them next to each other first")
    # every pair about as close as the closest one spans the doorway: centre on it, not on one jamb
    near = d < d[i] + 0.15
    a, b = pa[near].mean(0), pb_a[k[near]].mean(0)
    v = b - a
    n = float(np.hypot(*v))
    dir_ = v / n if n > 1e-3 else np.array([1.0, 0.0])
    mid = (a + b) / 2
    return ({"at": [round(float(mid[0]), 3), round(float(mid[1]), 3)], "dir": [round(float(dir_[0]), 4), round(float(dir_[1]), 4)],
             "width": width}, round(float(np.median(ha[near] - hb[k[near]])), 3))


def clean_T(T) -> dict:
    try:
        out = {k: float(T[k]) for k in ("yaw_deg", "x", "z")}
        out["y"] = float(T.get("y", 0) or 0)
    except (KeyError, TypeError, ValueError):
        raise ValueError("T needs numeric yaw_deg, x, z (and y)") from None
    if not all(math.isfinite(v) for v in out.values()) or abs(out["x"]) > 1e4 or abs(out["z"]) > 1e4 or abs(out["y"]) > 100:
        raise ValueError("T is out of range")
    return out


def clean_door(d) -> dict:
    try:
        at = [float(d["at"][0]), float(d["at"][1])]
        dx, dz = float(d["dir"][0]), float(d["dir"][1])
        w = float(d.get("width", DOOR_WIDTH))
    except (KeyError, TypeError, ValueError, IndexError):
        raise ValueError("door needs at [x, z], dir [dx, dz] and width") from None
    n = math.hypot(dx, dz)
    if not all(math.isfinite(v) for v in (*at, dx, dz, w)) or n < 1e-6:
        raise ValueError("door values must be finite, dir non-zero")
    return {"at": at, "dir": [dx / n, dz / n], "width": min(3.0, max(0.6, w))}
