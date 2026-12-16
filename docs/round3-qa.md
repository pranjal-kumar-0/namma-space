# Round 3 Q&A cheat sheet

Short answers for the 5-minute Q&A. The same notes live in the deck (`/ppt`, press `N`). Numbers were measured on
`outputs/default_model` on a laptop CPU. `[TBD]` means not measured yet: fill it in before the pitch.

## Numbers to have in your head

| What | Value |
|------|-------|
| Demo scan | 399,998 points, 219,023 mesh vertices, 17 walls |
| Import of the demo `.glb` (scene, points, nav grid) | about 2.4 s |
| Nav grid build from points and walls | 157 ms |
| Grid | 251 x 362 cells at 5 cm (90,862 cells), 130.4 m2 walkable (52,165 cells) |
| A* route in the browser | median 4 ms, worst 49 ms over 400 random routes (Node 20, cold) |
| Full mesh | 13.1 MB (13,108,448 bytes) |
| Lite mesh | `[TBD]` (shown live on slide 11 once `model.lite.glb` exists) |
| `nav.json` | 121 KB |
| Capture time per 100 m2 | about 15 min (estimate) |
| Largest venue tested | `[TBD]` |
| Voice fallback (Whisper tiny) | about 0.3 s for a 3 s clip |

## SOP and capture

**How efficient is your capture SOP?**
One person, one iPhone with LiDAR, one continuous walk along the walls plus one pass through the middle, then
export from Polycam. Time per 100 m2: about 15 minutes (estimate).

**What is the SOP in one breath?**
Hug the walls with the phone facing inward and slightly down. Slow down at corners. Stand in each doorway and look
through it. Finish where you started so the loop closes. Tape a QR marker at each entrance and note where it is.

**What is the turnaround from capture to a usable map?**
Our import of the demo `.glb` takes about 2.4 s on a laptop, including the walkable grid. Polycam's own processing
time on top is `[TBD]`.

**Why LiDAR and not video?**
LiDAR gives metric depth with no scale drift and copes with plain walls where video struggles. We still have a video
pipeline (Depth-Anything depth, CPU only) as the fallback when no LiDAR phone is available.

## Reconstruction

**How good is the reconstruction?**
It is the Polycam LiDAR mesh, so the geometry is measured and to scale in metres. Walls and doorways are re-derived
from it for navigation. Error against a tape measure: `[TBD]`.

**What are the model sizes?**
Full mesh is 13.1 MB for the demo room. The lite mesh is a compressed copy chosen before download. Its size: `[TBD]`.

## Pathfinding

**How accurate is the pathfinding?**
The grid is 5 cm. A cell is walkable only if the nearest obstacle is at least 25 cm away (15 cm in doorways). Routes
go around walls and furniture, never through them, and never cut corners. Error against real walking: `[TBD]`.

**How does it choose a route?**
A* over 8 neighbours with an octile heuristic. A step costs length x (1 + 0.3 m / clearance), so routes keep to the
middle of gaps. The cell path is then string-pulled into straight legs and smoothed.

**Is it fast enough?**
Median route is about 4 ms on the demo grid, worst 49 ms over 400 random routes, all in the browser with no server call.

**What if the user goes off route?**
We detect it and run A* again from where they stand.

**Stairs and multiple floors?**
Not yet. A staircase is a zone and a place, but the grid is one floor. Multi-floor is a next step.

## Search

**What does search handle?**
Fuzzy matching on names, categories and aliases, a curated synonym list (couch = sofa, wc = toilet, bin = dustbin),
and "nearest ..." which ranks by walking distance, not straight line. Weak matches are dropped, so an unknown name
returns nothing rather than noise.

**Voice search offline?**
Chrome, Edge and Safari use the browser's speech recognition. Elsewhere we record the phrase and run Whisper tiny on
our server, about 0.3 s for a 3 s clip.

## Scalability

**Does it scale to a big venue?**
Memory is one byte per 5 cm cell, so 1,000 m2 is 400,000 cells. Search time grows with the cells explored. The lite
mesh keeps the download small, and navigation does not need the mesh at all. Largest venue tested: `[TBD]`.

**What would you do for a very large venue?**
Split the grid into tiles and plan hierarchically (doors and corridors first, fine grid last). Not built yet.

## AR

**Why QR anchors and not GPS or SLAM alone?**
GPS does not work indoors, and SLAM drifts and has no map of the building. A QR anchor gives a known pose in the
scan for the price of a sticker.

**How does calibration work?**
Each marker stores the scan id, its position (x, z) and the direction it faces (yaw). Standing at it and pointing the
phone at it, the first AR frame maps the XR pose to the marker pose: rotate by yaw, translate to (x, z). Floor height
comes from the `local-floor` reference space.

**What about iPhone?**
Safari has no WebXR, so iPhone gets a 2D route with a compass and the step list. AR targets Android Chrome with ARCore.

**What if tracking drifts?**
Recalibrate at any marker. If the user is more than 1 m off the path we reroute.

## Why not something else

**Why not Google Maps indoor or Bluetooth beacons?**
Indoor maps need the venue to publish a floor plan, and beacons need hardware. We need one phone scan and printed
QR stickers.

**What would you do next?**
Multi-floor routes, a scan-to-publish flow for venue staff, and crowd-aware routing.
