# Round 3 prep: AR navigation, lite models, /ppt pitch deck

The Round 3 finale is on 16 and 17 Dec 2026 at IIT Bombay. Read `README.md` and this file first, then
`web/index.html`, `web/nav.js`, `web/pois.js`, `server.py` and `roomkit/nav.py`.

The demo scan is `outputs/default_model`. It is gitignored, so leave it in place.

## Rules for every agent
- Commits: several small, logical commits. **No Co-Authored-By line and no AI attribution** in any commit message.
- Do not commit `docs/presentation.html` or `docs/round2/`.
- No new build step. Plain ES modules in `web/`, three.js 0.170 through the existing importmap.
- UI style: modern and clean, like map apps.
  - White surfaces, one blue accent, Inter, soft shadows, rounded corners.
  - No themed concepts, no gradients, no em dashes in copy.
  - Use the Solar icons already in `web/icons.js`.
- Don't break Round 2 features:
  - search
  - POIs and zones
  - routes
  - the walkthrough
  - voice
  - QR codes
- Run `tests/test_nav.py`, `tests/test_zones.py` and `tests/test_transcribe.py` before the final commit.
- Verify UI changes with headless Chrome screenshots (`google-chrome-stable --headless=new`). Look at the screenshots.

## Part A: compressed "lite" model, user's choice before download

Today, `outputs/<id>/model.glb` is a Polycam mesh of about 13 MB for one room. A large venue can be over 100 MB.

1. **Build step.**
   - Add `roomkit/compress.py`. It makes `model.lite.glb` from `model.glb` by running
     `npx --yes @gltf-transform/cli@4` (pin an exact version that works).
   - Settings:
     - `optimize` with weld, simplify to about 50% (keep the error low, about 0.001)
     - meshopt compression
     - textures resized to at most 2048 px and converted to WebP (or keep JPEG if WebP breaks the loader)
   - Node is installed both locally and on the VPS (`/usr/bin/node`).
   - Also add a CLI: `python -m roomkit.compress outputs/<id>`.
   - Call it from the import pipeline, wherever `model.glb` gets written for a Polycam scan.
   - If it fails, log the error and carry on. The import must never break because of compression.
2. **Server.**
   - Add `model.lite.glb` to `RESULT_FILES` with the right MIME type.
   - Expose the sizes of both models in whatever the viewer already fetches, for example `scene.json` or `status.json` extras.
   - If `model.lite.glb` is missing, the viewer just loads the full model.
3. **Viewer** (`web/index.html`):
   - The mesh loader needs `MeshoptDecoder` from `three/examples/jsm/libs/meshopt_decoder.module.js`.
   - **Before the model is fetched**, show a small, unobtrusive control near the loading state: "Full 13.1 MB" or "Lite 3.2 MB".
     - Picking one loads that file.
     - Remember the choice in localStorage.
     - Default to Lite when the full model is over 25 MB, otherwise Full.
   - Add the same toggle to the settings menu. Switching reloads the mesh without a page reload.
   - The mesh is only visual. Navigation uses `nav.json`, so routes don't change.
4. Run it on `outputs/default_model`. Report both sizes and the load time, and check the lite mesh still looks right in a screenshot.

## Part B: AR navigation on the phone (WebXR, Android Chrome)

This is the bonus criterion: "live directional arrow overlays on site". iPhone Safari has no WebXR, so:
- the target is **Android Chrome with ARCore**
- on unsupported devices, show a clear fallback card

### Localization: QR anchors
Printed QR markers are taped at known spots. Each one encodes the scan id, the marker position (x, z), and the
direction the marker faces (yaw).

The user starts AR by standing at a marker and pointing the phone straight at it. At that moment the XR viewer pose
is mapped to the marker pose:
- position: the marker position plus about 0.4 m out from the wall
- heading: opposite to the marker facing

This gives a rigid transform from XR space to scan space, in x, z and yaw only. The floor height comes from WebXR's
`local-floor` reference space.

### Pieces
1. **Anchors as data.**
   - Add an `anchor` POI kind, stored in `pois.json` through the existing API: `kind: "anchor"`, `pos`, `yaw`.
   - The viewer gets an "Add AR marker" action. Click the floor, then drag or click to set the facing direction.
   - Render anchors as small distinct pins. They stay hidden from search results unless a setting is on.
2. **Printable markers page.** `web/markers.html?scan=<id>` shows one A4 page per anchor:
   - a big QR code that deep-links to `https://<host>/ar.html?scan=<id>&anchor=<anchorId>`
   - the anchor name
   - a "tape at chest height facing the room" note
   - Use the existing qrcode-generator import.
3. **AR page.** `web/ar.html` plus `web/ar.js`:
   1. Load `nav.json` and `pois.json` and reuse `web/nav.js` (route, steps, smooth) and the search from `web/pois.js`.
   2. Flow: open from the QR, then pick a destination (search box, place list, or `?to=`). Then "Start AR", which
      starts an `immersive-ar` session with `local-floor` and `dom-overlay` for the HUD.
   3. On the first frame, calibrate the transform from the anchor.
   4. Draw the route in scan space through the calibration transform:
      - floor chevrons every 0.5 m along the path, about 2 cm above the floor
      - a destination pin
      - a big direction arrow in the HUD, plus the next step text and the remaining distance
   5. Reroute when the user is more than 1 m off the path.
   6. "Recalibrate" lets the user stand at any marker and re-scan it with the normal camera.
      - Use `BarcodeDetector`.
      - Exit AR to scan if needed; that's acceptable.
   7. Arrival: within 1 m of the goal, show "You have arrived".
   8. Without WebXR: show a 2D fallback. That is the minimap-style route plus compass heading from
      `DeviceOrientationEvent` and the step list. It says "AR needs Android Chrome".
4. **Entry points.**
   - The place card in the viewer gets an "AR" button that shows a QR code to open `ar.html?scan&to=` on the phone.
   - Add a link to the markers page in the settings menu.
5. **Desktop test.**
   - Add `?sim=1` to `ar.html`. It runs the same render loop without XR: a WebGL camera at the anchor pose, moved
     with WASD.
   - Use it to screenshot and verify the route alignment in headless Chrome.
   - Write a small unit check that a known XR pose maps to the right scan point (`tests/test_ar_calib.html` or a Node script).
6. For `default_model`, create 2 anchors: Main door and Side door, facing into the room.

## Part C: `/ppt` pitch deck in the website

The deck is for a 10-minute live pitch plus a 5-minute Q&A, judged on:
- SOP execution
- reconstruction quality
- viewer UX
- search and pathfinding
- pitch and Q&A
- the AR bonus

### Route
- Serve the deck at `/ppt` as `web/ppt/index.html` (the static mount uses `html=True`).
- `/ppt` must redirect or resolve cleanly, without a trailing-slash 404.
- The deck has its own CSS and JS. Nothing in the viewer changes.

### Design
Take the reference design (a "Sift" landing page) and match it to our app:
- page background: cool light grey `#f3f5f9`
- **huge bold display headlines**, using an expanded/wide sans such as "Unbounded" or "Archivo" at width 125
  (Google Fonts), with the second line in the accent blue (`#2b50f6` style, matching the app's blue)
- small blue **monospace eyebrow labels** in uppercase with letter spacing ("HOW IT WORKS"), in JetBrains Mono
- Inter for body text in muted slate
- white rounded cards (radius about 22 px) with very soft shadows
- numbered black circle steps with a thin blue rule above them
- mono captions under figures ("time →" style)
- No gradients, no emoji, no em dashes, nothing that looks AI-generated. Plenty of whitespace.

### Slides
16:9, scaled to fit any screen, about 11 to 12 slides:
1. Title: "Room3D". Line two in blue: "Google Maps, indoors." Team teamFaah(), Namma Space, Techfest 2026-27.
2. Problem: big indoor spaces and static 2D floor plans.
3. Capture SOP. This is the LiDAR workflow with iPhone and Polycam:
   - the walk pattern
   - corners and doorways
   - closing the loop
   - marking anchors
   - the time per 100 m² (placeholder, marked)
4. Pipeline, as a 5-step numbered row like the reference: Capture, Import, Walkable grid, Places and zones,
   Navigate and AR.
5. Reconstruction: an embedded live 3D preview of `default_model`. Load `model.lite.glb` if present into a small
   three.js canvas inside a white card, slowly orbiting.
6. Walkable grid: an animated visual of the nav grid.
   - Draw `nav.json` on a canvas.
   - Clearance shows as blue intensity.
   - A* expands, then the path draws in. This is the "spectrogram card" moment.
7. Search and POIs: typo, synonyms and "nearest", shown as an animated search box typing "nearest dor" and results appearing.
8. Navigation: route, steps, ETA, reroute and walkthrough.
9. AR navigation: QR anchors, the WebXR overlay, and a diagram of the calibration.
10. Live demo cue slide: a big "Live demo" with the URL and a QR code to the live app.
11. Numbers and scalability:
    - processing time
    - grid size
    - A* time
    - model sizes, full and lite
    - Use real values measured from the repo and `outputs/default_model`.
    - Mark unknown ones with a visible `[TBD]` so they get filled in. **Never invent numbers.**
12. Thanks / Q&A, with the team and links.

### Motion
- Use GSAP 3 from jsDelivr.
- Smooth slide transitions: the outgoing slide slides and fades, the incoming headline reveals line by line, and
  elements stagger in.
- Each slide also has its own animation (the grid A* animation, the search typing, the pipeline steps filling in).
- Restrained, 60 fps, nothing bouncy.
- Respect `prefers-reduced-motion`.

### Controls
- Arrow keys, space, PageUp/PageDown and clicks move between slides.
- `F` toggles fullscreen.
- The URL hash is the slide number, and the slide counter plus a thin progress bar sit at the bottom.
- `N` toggles a speaker-notes panel. Each slide has notes covering what to say and likely judge questions with short
  answers: SOP efficiency, turnaround time, pathfinding accuracy, scalability, and why LiDAR.
- Also write `docs/round3-qa.md` as a Q&A cheat sheet with the same answers.

### Verify
- Screenshot every slide in its final state at 1920x1080. Force GSAP timelines to `progress(1)` with a debug query
  param, for example `?static=1`.
- Check there are no console errors and no overflow.

## Deploy (only after everything is verified)
1. Push the branch to origin.
2. On `rakesh-vps` (`~/hackathon_projects/namma-space`, currently on `round2-nav`):
   - Check `git status` first and keep any local changes.
   - Check out the new branch.
   - Run `python -m roomkit.compress outputs/default_model` and add the anchors to its `pois.json`.
   - `sudo systemctl restart namma-space`
3. Use curl to check `https://room3d.kathrinaelangbam.xyz/ppt`, `/ar.html` and `model.lite.glb`.
4. Touch nothing else on the VPS.
