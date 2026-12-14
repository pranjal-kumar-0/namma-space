"""Where a scan sits on the world map, and its outline for the map page.

Convention (the same one web/map.js and the admin dialog use): geo = {lat, lng, heading_deg, scale, altitude_m}.
altitude_m lifts the scan's floor above the ground (an upper storey), 0 when left out. (lat, lng) is
the scan frame's origin (x = 0, z = 0). heading_deg is the compass bearing, clockwise from north, that the scan's
-z axis points to. At heading 0, -z is north and +x is east, so the default room appears upright on the map.
A scan point (x, z) in metres, with h = heading in radians, is at

    east  =  scale * ( x * cos h - z * sin h)
    north =  scale * (-x * sin h - z * cos h)

metres from (lat, lng).
"""
import base64
import math

import cv2
import numpy as np

MAX_POINTS = 200


def clean_geo(g) -> dict:
    """Validate a geo dict from the API. Raises ValueError with a message for the admin."""
    if not isinstance(g, dict):
        raise ValueError("geo must be an object")
    try:
        lat, lng, hd = float(g["lat"]), float(g["lng"]), float(g.get("heading_deg", 0))
        sc = float(g.get("scale", 1))
        alt = float(g.get("altitude_m", 0) or 0)
    except (KeyError, TypeError, ValueError):
        raise ValueError("geo needs numeric lat, lng and heading_deg") from None
    if not all(math.isfinite(v) for v in (lat, lng, hd, sc, alt)):
        raise ValueError("geo values must be finite numbers")
    if not -90 <= lat <= 90:
        raise ValueError("lat must be between -90 and 90")
    if not -180 <= lng <= 180:
        raise ValueError("lng must be between -180 and 180")
    if not 0 <= hd <= 360:
        raise ValueError("heading_deg must be between 0 and 360")
    if not 0.1 <= sc <= 10:
        raise ValueError("scale must be between 0.1 and 10")
    if not -50 <= alt <= 500:
        raise ValueError("altitude_m must be between -50 and 500")
    return {"lat": round(lat, 7), "lng": round(lng, 7), "heading_deg": round(hd, 2), "scale": round(sc, 4),
            "altitude_m": round(alt, 2)}


def scan_to_en(x: float, z: float, heading_deg: float, scale: float = 1.0) -> tuple[float, float]:
    """Scan metres (x, z) to (east, north) metres from the geo origin."""
    h = math.radians(heading_deg)
    return (scale * (x * math.cos(h) - z * math.sin(h)), scale * (-x * math.sin(h) - z * math.cos(h)))


def footprint(nav: dict, grow_m: float = 0.3, max_points: int = MAX_POINTS) -> list[list[float]]:
    """Outline of the walkable area from nav.json, as [[x, z], ...] metres in the scan frame, at most max_points.
    The walkable grid stops a body radius short of the walls, so it is grown by grow_m. [] when nothing is walkable."""
    w, h, cell = int(nav["w"]), int(nav["h"]), float(nav["cell"])
    cm = np.frombuffer(base64.b64decode(nav["clearance"]), np.uint8).reshape(h, w)
    step = max(1, int(round(0.1 / cell)))                      # work on a 10 cm grid
    hh, ww = h // step, w // step
    if hh < 2 or ww < 2 or not (cm > 0).any():
        return []
    mask = (cm[:hh * step, :ww * step].reshape(hh, step, ww, step) > 0).any(axis=(1, 3)).astype(np.uint8)
    r = max(1, int(round(grow_m / (cell * step))))
    k = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))
    pad = r + 2
    mask = cv2.copyMakeBorder(mask, pad, pad, pad, pad, cv2.BORDER_CONSTANT, value=0)
    mask = cv2.morphologyEx(cv2.dilate(mask, k), cv2.MORPH_CLOSE, k)
    cs, _ = cv2.findContours(mask, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_SIMPLE)   # external only: holes are filled
    if not cs:
        return []
    c = max(cs, key=cv2.contourArea)
    eps = 0.5
    while True:
        ap = cv2.approxPolyDP(c, eps, True)
        if len(ap) <= max_points:
            break
        eps *= 1.4
    ox, oz = nav["origin"]
    return [[round(ox + (float(px) - pad + 0.5) * step * cell, 2), round(oz + (float(py) - pad + 0.5) * step * cell, 2)]
            for px, py in ap.reshape(-1, 2)]
