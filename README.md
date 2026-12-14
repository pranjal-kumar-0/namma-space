# Trailo

Indoor maps from a phone scan: search a place, follow a route around real obstacles, walk it in 3D or with AR arrows. (Formerly Room3D.)

Turn a single handheld phone video of a room into a measurable 3D model: a colour point cloud, the
floor and ceiling, the walls as a clean floor plan, and furniture as labelled boxes with real sizes.
Everything runs on **CPU only** and the result opens in a browser viewer you can **walk through** in
first person.

The method and the capture SOP are written up in [`Room3D_Technical_Abstract.pdf`](Room3D_Technical_Abstract.pdf) (written when the project was called Room3D).

---

## 1. Requirements

- Python 3.10+
- `ffmpeg` and `ffprobe` on your `PATH` (system packages)
- ~4 GB RAM free; no GPU needed

On first run the depth and segmentation models (Depth-Anything-V2 metric-indoor, YOLOE) are downloaded
automatically into `models/`. Voice search in browsers without working speech recognition uses
`openai/whisper-tiny.en` (~150 MB), downloaded into `models/` on the first voice request; fetch it ahead of
time with `.venv/bin/python -m roomkit.asr`.

## 2. Setup

```bash
python -m venv .venv
.venv/bin/pip install -r requirements.txt
```

## 3. Reconstruct a room

Sample clips live in the test directory (`tests/data/`). Run the pipeline on one of them:

```bash
.venv/bin/python pipeline.py tests/data/room_bedroom.mp4
```

The result is written to `outputs/room_bedroom/`. Point it at your own clip the same way:

```bash
.venv/bin/python pipeline.py path/to/your_video.mp4 -o outputs/my_room
```

While it runs it prints each stage (`frames → poses → depth → fusion → walls → objects → done`).
A typical 30–60 s clip takes a few minutes on a multi-core CPU.

## 4. View and roam

```bash
.venv/bin/python server.py        # then open http://localhost:8000
```

Open a scan from the list. Toggle layers (points, walls, floor, ceiling, furniture, labels, camera
path), and press **Walk through** (the blue button at the bottom of the view) or `F` to drop into
first-person free-roam:

- **click the view** to capture the mouse (pointer lock, like a browser game): moving the mouse looks
  around with no button held and a crosshair appears. `Esc` frees the mouse, a second `Esc` (or **Exit walk**, or `F`)
  leaves walk mode. Until you click, dragging turns the view
- `W A S D` / arrow keys to move, with momentum (you speed up and coast to a stop), `Shift` to run
- `R` toggles auto-walk forward, so you don't have to hold `W`; `W`, `S` or `R` stops it, `A` / `D` still strafe
- **click to walk there**: a ring marks the floor spot under the crosshair, and clicking walks you to it
  along a route around furniture. Any movement key takes over again
- `Space` / `E` up, `Ctrl` / `Q` down; `/` frees the mouse and jumps to search
- on a phone or tablet: drag with the left thumb for a joystick, drag on the right to look, tap the floor to walk there
- walls and furniture block you (you slide along them), but you can step out of the room through doorways and gaps
- **View → Head bob and run zoom** turns off the gentle head bob and the field-of-view kick when running
  (off by default with reduced motion)

For video scans, **Tour** replays the path the camera took while filming. On first load the viewer opens
the demo scan `default_model`, a Polycam LiDAR mesh imported from `tests/data/31_10_2026.glb`
(`.venv/bin/python pipeline.py tests/data/31_10_2026.glb -o outputs/default_model`).

## 5. Outputs

Each run writes to `outputs/<name>/`:

| File | What it is |
|------|------------|
| `scene.json` | walls, furniture boxes, camera path, floor extent, ceiling height, in metres (Y-up, floor at `y = 0`) |
| `points.ply` | colour point cloud, opens in MeshLab / CloudCompare |
| `points.bin` | the same cloud packed for the web viewer |
| `model.glb` | textured mesh, for imported Polycam `.glb` scans |
| `model.lite.glb` | the same mesh welded, simplified to about half, meshopt compressed, textures at most 2048 px WebP (see Round 3) |
| `model.tiny.glb` | a very small copy (about 4 percent of the triangles, 256 px textures, about 190 KB) drawn on the map page |
| `nav.json` | walkable floor grid used for navigation (see below) |
| `pois.json` | the scan's places (points of interest), written when you add or edit one |

## 6. Capture SOP (summary)

Reconstruction quality is set at capture time. Film **one slow loop** around the room's edge with the
camera pointed inward and tilted slightly down so some floor is always visible; return to the start to
close the loop. Move steadily (~0.3–0.5 m/s), keep lighting even, and avoid fast pans, blank
textureless walls, mirrors, and glass. 20–60 seconds is enough. Full details are in the technical
abstract.

## 7. Layout

```
pipeline.py        CLI entry point (reconstruct a video)
server.py          local web app (upload + viewer)
roomkit/           pipeline stages: frames, sfm, depth, fusion, align, walls, furniture, export
roomkit/nav.py     walkable floor grid (nav.json) from the scan's points and walls
web/               the Three.js viewer (index.html)
web/nav.js         A*, path smoothing and turn-by-turn steps over nav.json (no dependencies)
web/pois.js        place categories, fuzzy search (Fuse.js) and the pins drawn in the scene
web/zones.js       zones: polygon helpers, the tinted floor regions and their name labels
web/ppt/           the /ppt pitch deck (index.html, ppt.css, ppt.js, notes.js)
web/voice.js       voice search phrase parsing, speech recognition and spoken guidance
web/ar.html, ar.js AR navigation page (WebXR on Android Chrome, 2D fallback, ?sim=1 desktop sim)
web/landmarks.js, ar_overlay.js  AR landmark editor tool, and the AR reticle, markers and wall overlay
web/ar_math.js     marker calibration and route maths for AR, no dependencies
web/markers.html   printable AR markers, one A4 page per anchor
roomkit/compress.py  model.lite.glb and model.tiny.glb from model.glb (gltf-transform through npx)
roomkit/geo.py     geo position of a scan on the world map (convention, validation, footprint outline)
web/map.html, map.js, mapcore.js  the map home page at /map (MapLibre + OpenFreeMap, tiny 3D models); /admin has Place on map
tests/test_geo.py  geo validation, footprint outline and the places API
roomkit/zones.py   zone outline validation used by the places API
roomkit/asr.py     speech to text (Whisper tiny) for the voice search fallback
tests/data/        sample videos, the demo .glb scan and its places (default_model_pois.json)
tests/test_nav.py  nav grid test on a synthetic two-room scan
tests/test_zones.py  zone outline validation and the places API accepting / rejecting zones
tests/test_transcribe.py  /api/transcribe on a spoken clip, parsed to the query "dustbin"
tests/test_ar_calib.mjs  AR calibration maths: a known XR pose maps to the right scan point (node)
docs/              technical abstract (PDF + HTML)
outputs/           reconstructions (created on run)
```

## 8. Round 2: places, search and navigation

Every scan gets a walkable floor grid at import time, and you can tag places in it, search them and get
walking directions that go around walls and furniture.

**Tag a place.** Press **Add place** (the pin-plus button on the right, or **Add place** above the places list), click the floor or the object
in the model, then type a name, pick a category and add any other names it goes by ("bin, trash").
Click a pin to open its sheet: **Directions**, **Start here**, **Edit**, **Delete**. Until a scan's places
are first edited, it shows generated ones: one per doorway in the walls and one per detected furniture box.

**Zones.** Rooms and areas are zones: named floor outlines drawn as a light tint in their category colour
with a crisp edge, and the name in small capitals on the floor. Hover a zone to highlight it and lift its
name into a label with its area; click it (or its name) to open its sheet with the area in m², the walking
distance and **Directions**. A route to a zone ends about 0.75 m inside it, at its nearest point by walking
distance (or at its middle when you are already in it), and "You are here" shows when your start point is in it.
To add one press **Add zone** (the pen-in-square button on the right, or above the places list), click the
corners on the floor, then click the first corner, double-click or press `Enter` to close it (`Backspace`
undoes a corner, `Esc` cancels) and name it like a place. **Edit** on a zone's sheet also offers **Redraw outline**.
While walking, zones fade to a faint outline so clicks still walk you to the floor spot.
The demo scan has four: Main hall, Entrance lobby, Corridor and Staircase landing.

**Search.** Type in the search field at the top left (or press `/`). Matching is fuzzy on names, categories and aliases, with
synonyms (sofa = couch, wc = toilet = restroom, door = entrance = exit, desk = table, ...). Start with
`nearest` ("nearest door") to rank matches by walking distance instead of by text match. Choosing a
result flies the camera there and opens its sheet. Searches can be shared as links:
`/?q=dustbin&go=1&from=side%20door` runs the search, sets the start point and draws the route.

**Voice search.** A mic button sits in the search field. Tap it and say where you want to go: "take me to the dustbin", "where is the main door",
"nearest fire extinguisher", "navigate to corridor". The field shows what it heard, the best match is
picked and its directions open. The parser (`web/voice.js`) strips the lead-in ("take me to", "how do I get
to", "where is", "please"...) and keeps "nearest" so the match is ranked by walking distance. Chrome, Edge and Safari recognise speech in the
browser. Where that is missing (Firefox) or blocked (Brave), the page records the phrase instead (it stops
after ~1.2 s of silence, 6 s, or a second tap) and `POST /api/transcribe` turns it into text on the server
with Whisper tiny (`roomkit/asr.py`, ~0.3 s for a 3 s clip on a laptop CPU). After one failure the page uses
recording for the rest of the session.

**Share a place.** **Share** on a place's sheet opens a QR code for its link
(`/?q=<name>&go=1#<scan>`, which opens the scan with directions to it) and a **Copy link** button. Print it
and stick it on the door.

**Directions and Start.** **Directions** draws the route on the floor and opens the directions sheet with
the distance, walking time and turn-by-turn steps. Routes to an object stop about half a metre in front of it.
**Preview** flies the camera along the route first, from above and behind, while the route unrolls just
ahead of it, and ends framed on the destination (about 3 s; any key, click or scroll skips it, and with
reduced motion it simply frames the whole route).
**Start** walks you along it in first person, with a live instruction card at the top ("Turn left in 2 m"),
and you can look around while it walks. Walk off the path
with `W A S D` and the route is recalculated from where you stand. Click the minimap to move the start
point. The **Walkable area** switch in the settings menu (bottom button on the right) shows the grid the routes are planned on.

**Voice guidance.** Off by default. Turn it on with the speaker button in the directions sheet or
**Voice guidance** in the settings. While you walk a route (with Start or on your own) it speaks the next
instruction: "Walk 4 metres, then bear right", "In 2 metres, bear right", "You have arrived at Dustbin".

**How it works.** `roomkit/nav.py` rasterises the scan at 5 cm: floor cells from points near floor height,
obstacles from anything between 0.15 m and 1.9 m, and detected walls drawn in solid except where they
have doorways. A distance transform gives each free cell its clearance, so a cell is walkable when the
nearest obstacle is at least 0.25 m away (0.15 m in doorways), and only the largest connected area is
kept. In the browser, `web/nav.js` runs A* (8-connected, octile heuristic, no corner cutting) with
a step cost of `length × (1 + 0.3 m / clearance)` so routes keep to the middle of gaps. It then
string-pulls the cell path into straight legs and smooths it for display. On the 251 × 362 demo grid
the longest route takes about 20 ms.

`nav.json` format:

```json
{"origin": [x0, z0], "cell": 0.05, "w": 251, "h": 362, "radius": 0.25, "walkable": 52165,
 "clearance": "<base64 uint8, w*h cells, row-major with rows along +z: clearance in cm, 0 = blocked>"}
```

Cell `(i, j)` covers `x0 + i*cell .. x0 + (i+1)*cell` and `z0 + j*cell .. z0 + (j+1)*cell`.

Places API (stored in `outputs/<id>/pois.json` as `[{id, name, category, aliases, pos: [x, y, z]}]`;
a zone also has `kind: "zone"` and `polygon: [[x, z], ...]`, and its `pos` is the label point inside it):

```
GET    /api/scans/<id>/pois            list (generated doors/furniture until first saved)
POST   /api/scans/<id>/pois            create or update {id?, name, category, aliases, pos}
                                       or a zone {id?, name, category, aliases, kind: "zone", polygon, pos?}
DELETE /api/scans/<id>/pois/<poi_id>
```

Zone outlines are checked by `roomkit/zones.py`: 3 to 64 corners, numbers within 1 km of the origin, at
least 0.25 m², no self-crossing. Repeated corners (a double-click) and straight-through corners are dropped
and the outline is stored anticlockwise; anything else gets a 400 with a readable reason.

Scans made before Round 2 have no `nav.json`. Rebuild it from their `points.bin` and `scene.json`:

```bash
.venv/bin/python -m roomkit.nav outputs/<id>
```

The demo places for `default_model` are kept in `tests/data/default_model_pois.json`. To restore them,
copy that file to `outputs/default_model/pois.json`. Test the nav grid and the zone validation with:

```bash
.venv/bin/python tests/test_nav.py
.venv/bin/python tests/test_zones.py
.venv/bin/python tests/test_transcribe.py
node tests/test_ar_calib.mjs
```

## 9. Round 3: lite model and AR navigation

**Lite model.** Importing a Polycam `.glb` also writes `model.lite.glb`: welded, simplified to about 50% (error
0.001), meshopt compressed, textures capped at 2048 px as WebP. It runs `@gltf-transform/cli@4.5.1` through `npx`
(Node is needed), and if that fails the error is logged and the import carries on with the full model only.
Make or refresh one by hand with `.venv/bin/python -m roomkit.compress outputs/<id>`. `default_model` goes from 13.1 MB
to 1.7 MB. While a mesh loads, the viewer shows `Full 13.1 MB | Lite 1.7 MB`; the choice is remembered
(default Lite when the full model is over 25 MB) and the same switch is in Settings, Model, which swaps the mesh without
a reload. Routes use `nav.json`, so they do not change. `scene.json` carries `model_sizes: {full, lite}` (bytes).

**AR markers.** A marker is a place with `kind: "anchor"`, `pos` and `yaw` (the way it faces, `atan2(dx, dz)` in the
floor plane). Press **Add AR marker** (QR button on the right), click the floor where it is taped, then click the way it faces
(or press and drag toward the room). Markers show as small pins with a floor arrow, and stay out of search
unless **Settings, AR navigation, Show AR markers in search** is on. `default_model` has two, Main door and Side door.

**AR landmarks (no printing).** A landmark is a place with `kind: "landmark"`, two floor points `a` and `b` (3 numbers each, 0.3 to 20 m apart),
an optional `hint` and a `photo` (JPEG data URL under 120 KB). In the viewer press **Add landmark**, click point A then B on a big known
feature (a door; floor level points work best) and fill in the name; the viewer takes the picture itself. On the phone the visitor picks
it under "Where are you?" (or `ar.html?scan=<id>&landmark=<id>`), taps the same two points in AR (WebXR hit-test), and the transform is
solved from the two pairs (`solveTwoPoint` in `ar_math.js`). Wider landmarks give a better heading. Landmarks stay out of search and pins.
`tests/data/default_model_landmarks.json` is the demo one. Desktop check: `ar.html?sim=1&to=<place>&landmark=<id>&auto=1` (add `&stop=find|a|b|bad|confirm|adjust`).

**Printing.** Settings, **Print AR markers** (or `/markers.html?scan=<id>`) shows one A4 page per marker: a large QR code to
`/ar.html?scan=<id>&anchor=<anchor id>`, the name, and "tape at chest height, facing the room". Print it and tape it up
at the spot marked in the viewer, facing the way its arrow points.

**On the phone (Android Chrome with ARCore).** Scan a marker with the camera app, which opens `ar.html` with that marker chosen.
Pick a destination (search, the list, or `&to=<place id>`; the place sheet's **AR** button makes a QR code for that).
Stand at the marker, point the phone straight at it and tap **Start AR**. The average of the first 15 tracked poses (about 0.5 s, "Hold still") is mapped to the marker
pose (0.4 m out from the wall, looking at it), so floor chevrons every 0.5 m, a destination pin and a HUD arrow with the next step
and the distance left line up with the scan. More than 1 m off the path reroutes; within 1 m of the goal shows
"You have arrived". **Recalibrate** ends AR and scans another marker with the normal camera (`BarcodeDetector`), then Start AR again.
Without WebXR (iPhone, desktop) the page says "AR needs Android Chrome" and shows a 2D map, steps and a compass arrow.

**Desktop test.** `/ar.html?scan=default_model&anchor=anchor-main-door&to=windows&sim=1&auto=1` runs the same scene without
XR: the simulated phone starts at an arbitrary pose, calibrates the same way, and moves with `W A S D`, `Q E` and mouse drag, over
the lite mesh so you can check the route against the room. `node tests/test_ar_calib.mjs` checks the calibration maths.

## 10. Admin panel and AI auto-label

The site has two faces. Visitors get the viewer at `/`: search, routes, walkthrough, voice, QR and AR, with no edit
tools and only published scans. You manage everything at `/admin`, behind a password.

### Admin panel

Set `ADMIN_PASSWORD` (and optionally `ADMIN_SECRET`, which signs the session cookie) in the environment or in a `.env`
file next to `server.py`; copy `.env.example` to start. Without a password every admin endpoint answers 503 and the
server logs a warning at startup. Sign-in sets an HttpOnly, SameSite=Strict cookie that lasts 7 days (Secure behind
https), and 10 wrong passwords from one address lock it out for 10 minutes. Every write also needs the header
`X-Trailo: 1`.

- `/admin`: upload a scan (GLB, zip or video; chunked and resumable), rename scans, publish or unpublish them, pick
  the default scan, rebuild the walkable map, build the lite model, print AR markers, delete (type the name to
  confirm). New uploads start as drafts; scans from before the panel count as published.
- `/admin/edit?scan=<id>`: the viewer in edit mode, with add place, add zone, add AR marker, redraw outline, edit and
  delete, plus the labels panel on the right.
- Draft scans return 404 to visitors (their results, places and labels too); published ones keep working for AR and
  markers. `outputs/site.json` holds the default scan (`default_model` until you change it) and `MAX_UPLOAD_MB`
  (default 1024) caps uploads.

### AI auto-label

Geometry decides where the rooms are and the model only decides what to call them, so a small or free vision model is
enough and the outlines stay exact.

1. `roomkit/autolabel.py` splits the walkable grid into rooms. Passages narrower than 1.2 m are doorways and cut
   rooms apart, wide openings keep a hall in one piece, and regions under 2 m2 are dropped. Each region becomes a valid
   outline (`approxPolyDP` at 0.1 m) with its area, size, neighbours and doorways.
2. The editor renders what the model needs from the textured mesh: a top-down plan (long side 1024 px) with each
   region outlined and numbered, and a few eye-level views (640 px) of the largest regions.
3. `roomkit/llm.py` sends one chat-completions request with those images, the region table and your label list. The
   answer names each region from the list (or `null`, or a suggestion for something not on the list) and lists point
   features seen in the plan, such as doors and stairs.
4. The server converts pixels to metres, snaps places to the walkable floor within 1.5 m, drops answers under 0.4
   confidence and anything that duplicates an existing place or zone, and returns **proposals only**.
5. They appear as dashed ghost zones and hollow pins. Change the label, then Accept or Reject each, or Accept all.
   Accepted items are saved with `source: "ai"` and are ordinary places from then on.

Edit the label list in the labels panel (each label has a category and an optional hint such as "near the big screen").

The provider is any OpenAI-compatible chat-completions endpoint with image input, called over plain HTTP. Set three
variables, in `.env` or the environment:

| Service | `LABEL_API_BASE` | `LABEL_MODEL` |
| --- | --- | --- |
| Google AI Studio (default, free tier) | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-2.5-flash` |
| Groq (free tier) | `https://api.groq.com/openai/v1` | `qwen/qwen3.8-27b` |
| OpenRouter | `https://openrouter.ai/api/v1` | any vision model, e.g. `google/gemini-2.5-flash` |
| OpenAI | `https://api.openai.com/v1` | `gpt-4o-mini` |

`LABEL_API_KEY` holds the key. Groq's free tier allows about 100 requests a day and 8000 tokens a minute, so one
auto-label is exactly one request and `LABEL_MAX_IMAGES` (default 4) caps the images in it: the top-down plan first,
then views of the largest regions. The request asks for a JSON schema, falls back to plain `json_object` when the
service rejects that, and then to prompt-only JSON that is parsed leniently. A rate limit shows the service's wait
time. `LABEL_PROVIDER=fake` gives deterministic labels with no network, for tests and demos.

Tests: `tests/test_admin.py` (auth, drafts, rate limit) and `tests/test_autolabel.py` (regions, provider, endpoint).

## Pitch deck

`/ppt` serves a 12 slide deck built from the real scan: the 3D slide loads `default_model` live, the grid, search
and route slides run `web/nav.js` and `web/pois.js` on its `nav.json` and `pois.json`. Arrow keys, space, PageUp and
PageDown move between slides, `F` toggles fullscreen, `N` shows the speaker notes. The URL hash is the slide number.
`?static=1` jumps every animation to its end state (for screenshots). Likely judge questions and short answers are in
[`docs/round3-qa.md`](docs/round3-qa.md). Figures not measured yet show as `[TBD]`.

## LiDAR scans (Polycam)

Upload (or pass to `pipeline.py`) a Polycam **Raw Data** export as a `.zip` or folder instead of a video.
Measured depth and metric poses replace SfM and the depth network, so the rest of the pipeline is unchanged.
It expects `keyframes/{corrected_images|images}`, `keyframes/{corrected_cameras|cameras}` (fx, fy, cx, cy,
`t_00..t_23` camera-to-world) and `keyframes/depth` (16-bit mm PNG). `roomkit/polycam.py` picks the camera axis
convention by checking which one makes the depth maps agree. `tests/make_polycam_synthetic.py` builds a fake
export from an existing scan for testing.

## Credits

Icons: Solar by 480 Design, CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/), "Bold Duotone" style
(and "Linear" for small toolbar and header buttons), inlined in `web/icons.js`.

QR codes: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) by Kazuhiko Arase, MIT
licence, loaded from jsDelivr (`qrcode-generator@1.4.4`) when a QR code is first opened.
