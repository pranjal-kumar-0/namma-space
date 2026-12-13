# Admin panel + AI auto-labeling

Goal: split Trailo into a **public viewer** (`/`) and a password-protected **admin panel** (`/admin`), and add an
"Auto-label with AI" step for zones and places. Round 3 is on 16 and 17 Dec 2026, so the public viewer must keep
working exactly as it does today for visitors.

First read `README.md`, `docs/round3-plan.md`, `server.py`, `web/index.html`, `web/pois.js`, `web/zones.js`,
`roomkit/zones.py` and `roomkit/nav.py`.

## Rules
- Work on branch `admin-panel`, created from `main`.
  - Small, logical commits. **No Co-Authored-By line and no AI attribution.**
  - Do not merge into `main`, do not push, and do not deploy.
  - Do not commit `docs/presentation.html` or `docs/round2/`.
- **Do not use the Anthropic / Claude API or SDK.** The AI provider is any OpenAI-compatible chat-completions
  endpoint, called over plain HTTP with `urllib` or `httpx` (whichever is already installed; no new heavy deps).
- No build step. Plain ES modules and three.js 0.170 through the existing importmap.
- UI: modern and clean, map-app style, the same as the current viewer.
  - Same tokens, Inter, Solar icons from `web/icons.js`.
  - No gradients, no emoji, no em dashes in copy.
- Don't break any of these:
  - search
  - routes
  - the walkthrough
  - voice
  - QR
  - AR (`ar.html`, `markers.html`)
  - `/ppt`
  - the lite model toggle
- Run `tests/test_nav.py`, `tests/test_zones.py`, `tests/test_transcribe.py` and `node tests/test_ar_calib.mjs`,
  plus the new tests, before the final commit.
- Verify the UI with headless Chrome screenshots (`google-chrome-stable --headless=new`, or a small CDP script), and
  look at every screenshot.
- Leave `outputs/default_model` in place (it is gitignored). Never delete scans while testing. Use a copy instead,
  e.g. `outputs/_admintest`, and remove only that copy.

## 1. Auth (server.py)
- Set the password with the env var `ADMIN_PASSWORD`. Sign the session with `ADMIN_SECRET`; if that is unset, derive
  the secret from the password.
- If `ADMIN_PASSWORD` is unset, every admin endpoint returns 503 "Admin is not configured", and a warning is logged at
  startup. Don't add a localhost exception: on the VPS nginx proxies everything from 127.0.0.1.
- Endpoints:
  - `POST /api/admin/login {password}`
    - Compare with `hmac.compare_digest`.
    - Return an HttpOnly cookie `trailo_admin` holding an HMAC-signed expiry, valid for 7 days, with `SameSite=Strict`,
      `Secure` when the request came in over https (check `X-Forwarded-Proto`) and `Path=/`.
    - Rate limit: at most 10 failed attempts per IP per 10 minutes, then 429. Use the IP from `X-Real-IP` or
      `X-Forwarded-For`, otherwise the client host.
  - `POST /api/admin/logout`
  - `GET /api/admin/me` returns `{admin: true|false}`.
- A dependency, `require_admin`, protects **every write**:
  - uploads (`/api/uploads*`)
  - POI POST and DELETE
  - scan delete, publish and rename
  - rebuilding nav and the lite model
  - labels
  - autolabel

  Admin write requests must also send the header `X-Trailo: 1`, as cheap CSRF protection on top of SameSite.
- Public GETs stay open: results, pois, nav and scene. They remain unauthenticated, because the public viewer and AR
  need them.

## 2. Scans: published vs draft
- Store per-scan metadata in `outputs/<id>/meta.json`:
  - `{name, published: bool, created, updated}`
  - The existing job record can stay as it is. Put the new fields in meta and merge them into `public(job)`.
- Keep one site-wide default in `outputs/site.json`: `{default_scan: "<id>"}`. `default_model` stays the default
  until an admin changes it.
- `GET /api/jobs`:
  - For the public, it returns only published, finished scans.
  - For an admin, it returns everything, including status and progress.
- Admin endpoints:
  - `PATCH /api/admin/scans/{id}` with `{name?, published?}`
  - `POST /api/admin/default {scan}`
  - `DELETE /api/admin/scans/{id}`. This removes the outputs dir, and the job too. Refuse to delete the current
    default scan.
  - `POST /api/admin/scans/{id}/rebuild-nav`, which runs `roomkit.nav` in the threadpool
  - `POST /api/admin/scans/{id}/compress`, which runs `roomkit.compress`
- On the public side, `result_file` for an unpublished scan returns 404 unless the request is from an admin. Draft
  scans stay private, while AR and markers keep working for published ones.
- Existing scans count as published (backfill: a missing meta means published), so nothing disappears for visitors.

## 3. Public viewer (`/`, web/index.html)
- Visitors see:
  - search
  - place cards
  - Navigate / Go
  - the walkthrough
  - the minimap
  - layers
  - voice
  - AR and QR on the place card
  - the Full/Lite toggle
- Hidden for visitors, and also not wired, because the server refuses those writes anyway:
  - the upload button, dropzone and drop veil
  - the scan/job list of all scans (when more than one scan is published, a simple published-scan picker is fine)
  - Add place, Add zone and Add AR marker
  - Edit/Delete on cards
  - Redraw outline
  - "Print AR markers"
- Load `site.json`'s default scan unless `?scan=` is given.
- Implementation:
  - Keep one codebase. `index.html` decides its mode at startup: `EDIT = location.pathname.startsWith('/admin/edit')`
    and `/api/admin/me` is true.
  - Add `body.public` or `body.edit` and gate the tools with CSS plus guards in the handlers.
  - Make the asset paths work from `/admin/edit` (absolute `/nav.js` etc., or `<base href="/">`; check that the
    importmap and the dynamic imports still resolve).
- Copy changes for the public mode: the empty state says the space isn't published yet instead of asking for an
  upload.

## 4. Admin panel (`/admin`)
New files: `web/admin/index.html`, `web/admin/admin.js` and `web/admin/admin.css`, reusing the viewer's design tokens.
The server serves `/admin` and `/admin/` as the panel, and `/admin/edit` serves `web/index.html` (edit mode). Put these
routes before the static mount.

- **Login screen.** A password field and a "Sign in" button with an error state. Then the dashboard.
- **Dashboard.**
  - Header: Trailo Admin, "View site" link, Sign out.
  - **Upload card.** Move the existing chunked upload flow here (GLB from Polycam, or video), with the same
    `/api/uploads` API and progress. When processing finishes, show the actions "Open editor" and
    "Open editor and auto-label".
  - **Scans table.** For each scan:
    - name (editable inline)
    - date
    - status and progress for running jobs (poll)
    - model sizes, full and lite
    - place and zone counts
    - a Published toggle
    - a "Default" radio or star
    - actions: Open editor, View public, Print AR markers (`/markers.html?scan=`), Rebuild nav, Build lite model,
      Delete (with a confirm dialog that requires typing the name)
  - Empty and error states.
- **Editor** (`/admin/edit?scan=<id>`). This is the viewer in edit mode. Everything that exists today for editing lives
  here: add, edit and delete places; draw zones; add AR markers; redraw outlines. A slim top bar has
  "Back to admin", the scan name, a Draft/Published pill and "View public".
- **Labels panel**, on the right side of the editor:
  - The label vocabulary for this scan, stored as `outputs/<id>/labels.json` (`GET` is public-safe but only used by
    admin; `PUT` is admin only).
  - Defaults, used when the file is missing:
    - Main hall, Lobby, Reception, Corridor, Entrance, Exit, Stairs, Lift
    - Restroom, Office, Meeting room, Classroom, Lab, Cafeteria, Store room, Seating area, Stage, Help desk
  - Each label is a chip with a category, mapped to the existing categories in `web/pois.js` (add any that are
    missing) and an x to remove it.
  - An input adds custom labels, for example "Juspay booth".
  - An optional per-label note, for example "near the big screen", passed to the AI as a hint.
  - The "Auto-label with AI" button sits here.

## 5. AI auto-label
Geometry decides **where** the regions are; the model only decides **what** they are. That keeps a cheap or free
vision model good enough, and it keeps the polygons accurate.

### 5a. Region proposals (`roomkit/autolabel.py`, pure and testable)
- Input: `nav.json`, the walkable grid with clearance, plus `scene.json` walls and doorways.
- Split the walkable area into rooms:
  - Use the clearance / distance transform with a watershed from clearance maxima.
  - Merge basins that touch across a wide opening.
  - Cut at narrow passages under about 1.2 m, i.e. doorways. Drop regions under about 2 m².
- Output polygons in scan x/z: `cv2.findContours` plus `approxPolyDP` at about 0.1 m, valid according to
  `roomkit/zones.py` (no self-intersection), plus area, bounding size, neighbours and doorways on the boundary.
- On `default_model` this should give roughly the hall and the corridor. Write `tests/test_autolabel.py` asserting
  sane regions: count 2 to 6, covering at least 80% of the walkable area, all valid polygons.

### 5b. Views
- The admin browser renders the images, because it already has the textured mesh, and POSTs them with the request.
- Images:
  1. An orthographic top-down render (ceiling layer hidden, about 1400 px on the long side) with each region outline
     drawn and its number in a big label.
  2. One eye-level view per region: camera at the region's label point, 1.5 m high, looking along the region's long
     axis, about 768 px, JPEG quality 0.8, at most 8 views.
- Send the pixel-to-world mapping of the top-down image (origin and metres per px) so pixel answers can be converted
  back.

### 5c. Provider (`roomkit/llm.py`)
- An OpenAI-compatible `POST {LABEL_API_BASE}/chat/completions` with `image_url` data URLs. Ask for
  `response_format: {type: "json_schema", ...}`, fall back to `json_object` on a 400, then parse leniently (strip
  code fences).
- Env:
  - `LABEL_API_BASE`, default `https://generativelanguage.googleapis.com/v1beta/openai` (Google AI Studio,
    free tier)
  - `LABEL_API_KEY`
  - `LABEL_MODEL`, default `gemini-2.5-flash` (make it trivial to change)
  - Document in the README that OpenRouter, Groq, OpenAI etc. work by changing these three.
- `LABEL_PROVIDER=fake` returns deterministic labels (the largest region gets "Main hall", a long thin one gets
  "Corridor", and so on), so tests and screenshots work without a key.
- Timeout of 120 s. Friendly errors: no key configured, rate limited (free tier 429: "try again in a minute"),
  model refused, bad JSON.

### 5d. The request
`POST /api/admin/scans/{id}/autolabel`, admin only:
- The body is `{images, mapping, labels}`.
- It computes the regions and calls the model once. The prompt gives:
  - the label list with notes
  - the region table (id, area, size, neighbours, doors)
  - the images
- The model returns:
  - `regions: [{id, label, confidence 0..1, reason}]`. The label must come from the list, or be `null`.
    Alternatively it can be `{suggested_label}` for something not in the list, which is shown as a suggestion and
    not auto-applied.
  - `places: [{label, category, x_px, y_px, confidence}]` for point features visible in the top-down image (doors,
    stairs, lifts, desks, counters).
- The server converts pixels to world coordinates and snaps places to walkable within 1.5 m, otherwise sets
  `object: true` at that spot.
- It drops anything under 0.4 confidence and dedupes against existing POIs (same label within 1 m, or overlapping
  zones with IoU above 0.5).
- It returns **proposals only**, without saving them.
- Run it in the threadpool. The UI shows a progress state ("Reading the scan…", "Asking the model…").

### 5e. Review UI (editor)
- Proposals render as dashed ghost zones and hollow pins.
- A list in the labels panel shows each proposal with its label (editable dropdown from the vocabulary), confidence and
  the reason on hover, and Accept / Reject buttons, plus "Accept all" and "Discard".
- Accepting writes through the existing POI API with `source: "ai"`, then reloads the pins. Zones use the region
  polygon.
- After accepting, everything is normal and editable.

## 6. Production hygiene
- An upload size limit (env `MAX_UPLOAD_MB`, default 1024) is checked at `POST /api/uploads`.
- Admin pages send `X-Robots-Tag: noindex` and `Cache-Control: no-store`.
- No secrets in the repo. Add an `.env.example` documenting:
  - `ADMIN_PASSWORD`
  - `ADMIN_SECRET`
  - `LABEL_API_BASE`
  - `LABEL_API_KEY`
  - `LABEL_MODEL`
  - `LABEL_PROVIDER`
  - `MAX_UPLOAD_MB`

  `server.py` loads a `.env` file next to it if present (a tiny parser, no dependency); `.env` is gitignored.
- README: a new "Admin panel" section and an "AI auto-label" section (how it works, how to set the key, which models).
- Tests:
  - `tests/test_admin.py`, using FastAPI's TestClient on a temp outputs dir if feasible, otherwise the live server on
    a port. It covers:
    - writes return 401 without the cookie and 200 with it
    - the `X-Trailo` header is required
    - unpublished scans give 404 to the public
    - `/api/jobs` filtering
    - the login rate limit
  - `tests/test_autolabel.py`: regions, plus the fake provider end to end through the endpoint.

## 7. Verify and report
- Run the server with `ADMIN_PASSWORD=dev LABEL_PROVIDER=fake`. Screenshot:
  1. the public `/` (no edit tools)
  2. the `/admin` login
  3. the dashboard
  4. the editor with the labels panel
  5. the auto-label proposals on `default_model` (fake provider)
  6. after Accept all, on a **copy** of the scan so `default_model`'s `pois.json` isn't changed
- Check that `/ppt`, `/ar.html?sim=1&auto=1&scan=default_model&anchor=anchor-main-door` and `/markers.html` still work.
- Final report:
  - the commit list
  - any deviations from this plan
  - anything not verified
