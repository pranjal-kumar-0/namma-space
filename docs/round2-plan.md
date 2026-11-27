# Round 2 plan: POIs, search and obstacle-aware navigation

Due 30 Nov 2026. Judged on: Spatial Indexing & POI Tagging, Pathfinding Accuracy, Search UI & Transition,
Code Cleanliness & Repository Setup. Demo must show: click a POI, search, follow a walkable floor path
that goes around walls AND furniture.

Work on branch `round2-nav`. Main demo scan is the Polycam LiDAR import `tests/data/31_10_2026.glb`
(scan id `default_model`, which the viewer opens by default). It has no furniture boxes, so obstacles
must come from the scanned geometry itself.

## Architecture

```
Python (import time)                       Browser
roomkit/nav.py  -> outputs/<id>/nav.json    web/nav.js   A*, smoothing, steps
  occupancy grid + clearance               web/pois.js  POI store, search, pins
server.py  GET/POST/DELETE /api/scans/<id>/pois  -> outputs/<id>/pois.json
```

## 1. Walkable grid (`roomkit/nav.py`, Python)

`build_nav(P, walls, ceiling, floor_extent) -> dict`, called from `export.write_outputs` so every scan
gets it, plus a CLI `python -m roomkit.nav outputs/<id>` that rebuilds it from `points.bin` +
`scene.json` (backfills old scans).

- Cell 0.05 m over floor_extent padded by 0.5 m.
- Floor: cells with >= 2 points at |y| < 0.06.
- Obstacles: cells with >= 3 points in 0.15 < y < 1.9, dilated 1 cell (chair legs).
- Walls: rasterise wall segments as blocked, with `openings` cut out (seals LiDAR gaps).
- Holes: binary_closing then fill holes, restricted to the room footprint.
- Clearance: `distance_transform_edt` on free space. Walkable if clearance >= 0.25 m
  (0.15 m inside doorway cells, `DOOR_RADIUS`, by design: scanned door leaves often stand half open and narrow the gap). Keep the largest connected component.
- Output `nav.json`: `{origin:[x0,z0], cell, w, h, radius, clearance: base64 uint8 (cm, 0 = blocked)}`.
- Add `nav.json` and `pois.json` to `RESULT_FILES` in server.py.
- Test: `tests/test_nav.py` builds a synthetic 2-room point set with a table in the middle and a door
  between rooms, asserts the table is blocked, the door is passable, and a path exists across rooms.

## 2. Pathfinding (`web/nav.js`, ES module, no build step)

- A* 8-connected, octile heuristic, no corner cutting, binary heap.
- Step cost `len * (1 + 0.3 / clearance)` so paths keep to the middle of gaps.
- Snap start/goal to nearest walkable cell (BFS ring); stop ~0.4 m in front of an object POI.
- Line-of-sight string pulling, then light smoothing for display.
- Turn-by-turn steps from the simplified polyline (> 30 deg = turn left/right), total distance, ETA at 1.2 m/s.

## 3. POIs and search (`web/pois.js` + server)

- `pois.json`: `[{id, name, category, aliases[], pos:[x,y,z]}]`.
- Server: GET (returns saved POIs, or auto ones if none saved), POST (create/update), DELETE.
- Auto POIs: one per wall opening ("Door n"), one per detected object box (video scans).
- Add POI mode: click on the model/floor (raycast), type name, pick category, save.
- Pins: CSS2D labels with a category icon; clicking a pin opens a card (name, category, path distance,
  Navigate button). Labels fade beyond ~8 m.
- Search box in the top bar: Fuse.js 7.5.0 from jsDelivr, keys name (w2), aliases, category,
  threshold 0.35, plus a small synonym map (sofa/couch, tv/screen, wc/toilet, meeting/conference).
  "nearest <category>" ranks by path length.
- Choosing a result flies the camera to it (~1 s eased tween) and opens its card.

## 4. Navigation UX (`web/index.html`)

- Path drawn on the floor at y = 0.02 as a flat ribbon with flowing chevrons, plus a pulsing goal ring.
- Directions panel (new "Navigate" tab or overlay): steps, distance, ETA, active step highlighted.
- "Go" auto-walks first person along the path (reuse walk tour code), camera eases toward look-ahead,
  arrival toast within 0.5 m.
- Manual WASD with path visible: reroute when > 1 m off path; walk collision uses the grid so
  furniture blocks you too.
- Top-down minimap in a corner: grid, path, POIs, user arrow.
- View toggle "Walkable area" draws the grid as a floor overlay (proves obstacle avoidance on video).

## 5. Repo and docs

- README: Round 2 section (POIs, search, navigation, nav.json format, how to rebuild nav, test command).
- Keep the existing visual language of the viewer (CSS variables, fonts).
- Verify in headless Chrome: default scan loads, search "door" works, path drawn, no console errors.
