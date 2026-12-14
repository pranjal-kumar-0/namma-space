"""Web app: upload a room video, watch progress, view the structured 3D room.

Run:  .venv/bin/python server.py [--host 127.0.0.1] [--port 8000]

Uploads are chunked (Cloudflare tunnels reject request bodies over 100 MB) and resumable:
  POST /api/uploads                      {filename, size}  -> {id, received}
  PUT  /api/uploads/{id}?offset=N        raw chunk bytes   -> {received}
  POST /api/uploads/{id}/finish                            -> job
Points of interest per scan (outputs/<id>/pois.json, auto doors + furniture until first saved):
  GET /api/scans/{id}/pois   POST /api/scans/{id}/pois  {id?, name, category, aliases, pos}
  zones (named floor areas) are POSTed with kind "zone" and polygon [[x, z], ...]; pos is then optional
  landmarks (two tapped points for AR calibration) use kind "landmark", a, b [x, y, z], hint, photo (JPEG data URL)
  DELETE /api/scans/{id}/pois/{poi_id}
Map home page: GET /api/places lists published scans that have a geo position (outline, tiny model, sizes).
Voice search fallback, for browsers without a working Web Speech API (Firefox, Brave):
  POST /api/transcribe   raw audio body (webm/ogg/mp4/wav, <= 2 MB) -> {text}
Admin (password in ADMIN_PASSWORD, see .env.example): the public viewer at / only reads. Every write, the scan
list with drafts, and /admin (the panel) and /admin/edit (the viewer in edit mode) need the signed cookie:
  POST /api/admin/login {password}   POST /api/admin/logout   GET /api/admin/me
  PATCH /api/admin/scans/{id} {name?, published?, geo?}   (geo {lat, lng, heading_deg, scale?} or null, see roomkit/geo.py)   POST /api/admin/default {scan}   DELETE /api/admin/scans/{id}
  POST /api/admin/scans/{id}/rebuild-nav|compress   GET /api/scans/{id}/nav-edits  PUT /api/admin/scans/{id}/nav-edits   GET/PUT /api/scans/{id}/labels
  GET /api/admin/scans/{id}/regions   POST /api/admin/scans/{id}/autolabel  (proposals only, nothing is saved)
Jobs run one at a time in a worker thread. Job state lives in outputs/<id>/status.json,
so queued/running jobs are picked up again after a restart.
"""

import base64
import hashlib
import hmac
import json
import logging
import math
import os
import queue
import re
import shutil
import threading
import time
import traceback
import uuid
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import pipeline
from roomkit import asr, autolabel, geo as geomod, llm, zones

ROOT = Path(__file__).parent
log = logging.getLogger("trailo")


def load_env(path: Path):
    """KEY=value lines from a .env next to this file. Real environment variables win."""
    if not path.exists():
        return
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        os.environ.setdefault(k.strip(), v)


load_env(ROOT / ".env")
OUTPUTS = Path(os.environ.get("TRAILO_OUTPUTS") or ROOT / "outputs")
UPLOADS = Path(os.environ.get("TRAILO_ASSETS") or ROOT / "assets")
PARTIAL = UPLOADS / ".partial"
for d in (OUTPUTS, UPLOADS, PARTIAL):
    d.mkdir(parents=True, exist_ok=True)

MAX_CHUNK = 64 * 1024**2          # client sends 8 MB; anything above this is refused
DISK_RESERVE = 1 * 1024**3        # keep this much disk free after an upload lands
KEEP_SOURCE_VIDEO = False         # delete the uploaded video once its job succeeds

app = FastAPI()
jobs: dict[str, dict] = {}
jobs_lock = threading.Lock()
work_q: "queue.Queue[str]" = queue.Queue()


# --------------------------------------------------------------------------- job state

def save_job(job: dict):
    d = OUTPUTS / job["id"]
    d.mkdir(parents=True, exist_ok=True)
    tmp = d / "status.json.tmp"
    tmp.write_text(json.dumps(job))
    tmp.replace(d / "status.json")


def max_upload() -> int:
    try:
        return int(float(os.environ.get("MAX_UPLOAD_MB", "1024")) * 1024**2)
    except ValueError:
        return 1024**3


# --------------------------------------------------------------------------- admin auth

COOKIE = "trailo_admin"
SESSION_DAYS = 7
MAX_FAILS, FAIL_WINDOW = 10, 600
fails: dict[str, list[float]] = {}
fails_lock = threading.Lock()


def admin_password() -> str:
    return os.environ.get("ADMIN_PASSWORD", "")


def _secret() -> bytes:
    s = os.environ.get("ADMIN_SECRET") or hashlib.sha256(b"trailo-session:" + admin_password().encode()).hexdigest()
    return s.encode()


def _sign(exp: int) -> str:
    return hmac.new(_secret(), str(exp).encode(), hashlib.sha256).hexdigest()


def make_session() -> str:
    exp = int(time.time()) + SESSION_DAYS * 86400
    return f"{exp}.{_sign(exp)}"


def is_admin(request: Request) -> bool:
    if not admin_password():
        return False
    tok = request.cookies.get(COOKIE, "")
    exp, _, sig = tok.partition(".")
    if not exp.isdigit() or not sig:
        return False
    return hmac.compare_digest(sig, _sign(int(exp))) and int(exp) > time.time()


def require_admin(request: Request):
    """Dependency for every write: a valid session cookie, and the X-Trailo header against cross-site posts."""
    if not admin_password():
        raise HTTPException(503, "Admin is not configured")
    if not is_admin(request):
        raise HTTPException(401, "Sign in to continue")
    if request.method not in ("GET", "HEAD", "OPTIONS") and request.headers.get("x-trailo") != "1":
        raise HTTPException(403, "Missing X-Trailo header")


ADMIN = [Depends(require_admin)]


def client_ip(request: Request) -> str:
    h = request.headers
    return (h.get("x-real-ip") or (h.get("x-forwarded-for") or "").split(",")[0]).strip() \
        or (request.client.host if request.client else "?")


class Login(BaseModel):
    password: str


@app.post("/api/admin/login")
def admin_login(body: Login, request: Request, response: Response):
    if not admin_password():
        raise HTTPException(503, "Admin is not configured")
    ip, now = client_ip(request), time.time()
    with fails_lock:
        recent = [t for t in fails.get(ip, []) if now - t < FAIL_WINDOW]
        fails[ip] = recent
        if len(recent) >= MAX_FAILS:
            raise HTTPException(429, "Too many attempts. Try again in a few minutes.")
        ok = hmac.compare_digest(body.password.encode(), admin_password().encode())
        if not ok:
            recent.append(now)
    if not ok:
        raise HTTPException(401, "Wrong password")
    secure = request.headers.get("x-forwarded-proto", request.url.scheme).split(",")[0].strip() == "https"
    response.set_cookie(COOKIE, make_session(), max_age=SESSION_DAYS * 86400, httponly=True, samesite="strict",
                        secure=secure, path="/")
    return {"admin": True}


@app.post("/api/admin/logout")
def admin_logout(response: Response):
    response.delete_cookie(COOKIE, path="/")
    return {"admin": False}


@app.get("/api/admin/me")
def admin_me(request: Request):
    if not admin_password():
        raise HTTPException(503, "Admin is not configured")
    return {"admin": is_admin(request)}


# --------------------------------------------------------------------------- scan metadata

def read_meta(job: dict) -> dict:
    """{name, published, created, updated, geo}. A scan without meta.json predates the admin panel: published."""
    p = OUTPUTS / job["id"] / "meta.json"
    m = {}
    try:
        m = json.loads(p.read_text())
    except (OSError, ValueError):
        pass
    created = job.get("created", 0)
    return {"name": m.get("name") or job.get("name") or job["id"], "published": bool(m.get("published", True)),
            "created": m.get("created", created), "updated": m.get("updated", created), "geo": m.get("geo")}


def write_meta(job_id: str, **changes) -> dict:
    meta = read_meta(jobs[job_id]) | changes | {"updated": time.time()}
    p = OUTPUTS / job_id / "meta.json"
    tmp = p.with_suffix(".tmp")
    tmp.write_text(json.dumps(meta))
    tmp.replace(p)
    return meta


def default_scan() -> str | None:
    """The scan the public viewer opens: site.json, else default_model, else the newest published finished one."""
    ok = lambda i: i in jobs and jobs[i]["status"] == "done" and read_meta(jobs[i])["published"]  # noqa: E731
    try:
        want = json.loads((OUTPUTS / "site.json").read_text()).get("default_scan")
    except (OSError, ValueError):
        want = None
    if want and ok(want):
        return want
    if ok("default_model"):
        return "default_model"
    return next((j["id"] for j in sorted(jobs.values(), key=lambda j: -j.get("created", 0)) if ok(j["id"])), None)


def public(job: dict) -> dict:
    j = {k: v for k, v in job.items() if k != "video"}
    meta = read_meta(job)
    j.update(name=meta["name"], published=meta["published"], updated=meta["updated"], geo=meta["geo"])
    if job["status"] == "queued":
        with jobs_lock:
            waiting = [x for x in jobs.values() if x["status"] == "queued"]
        waiting.sort(key=lambda x: x["created"])
        j["queue_position"] = next((i for i, x in enumerate(waiting) if x["id"] == job["id"]), 0) + 1
    return j


def load_jobs():
    for d in OUTPUTS.iterdir():
        st = d / "status.json"
        if st.exists():
            job = json.loads(st.read_text())
        elif (d / "scene.json").exists():   # results made by the CLI
            job = {"id": d.name, "name": d.name, "status": "done", "created": d.stat().st_mtime}
        else:
            continue
        if job["status"] in ("queued", "running"):
            if job.get("video") and Path(job["video"]).exists():
                job.update(status="queued", stage=None, frac=0)
                work_q.put(job["id"])
            else:
                job.update(status="error", error="The server restarted and the video is gone. Upload it again.")
            save_job(job)
        jobs[job["id"]] = job


def worker():
    while True:
        job_id = work_q.get()
        job = jobs[job_id]
        job.update(status="running", stage="frames", frac=0, started=time.time())
        save_job(job)
        last_save = [0.0]

        def progress(stage, frac):
            job["stage"], job["frac"] = stage, frac
            if time.time() - last_save[0] > 2:
                save_job(job)
                last_save[0] = time.time()

        try:
            scene = pipeline.process(Path(job["video"]), OUTPUTS / job_id, progress)
            job.update(status="done", stage="done", frac=1, walls=len(scene["walls"]),
                       objects=len(scene["objects"]))
            shutil.rmtree(OUTPUTS / job_id / "work", ignore_errors=True)
            if not KEEP_SOURCE_VIDEO:
                Path(job["video"]).unlink(missing_ok=True)
        except Exception as e:
            traceback.print_exc()
            job.update(status="error", error=str(e))
            shutil.rmtree(OUTPUTS / job_id / "work", ignore_errors=True)
        job["elapsed"] = time.time() - job["started"]
        save_job(job)


# --------------------------------------------------------------------------- uploads

class NewUpload(BaseModel):
    filename: str
    size: int


def upload_paths(upload_id: str):
    if not re.fullmatch(r"[0-9a-f]{32}", upload_id):
        raise HTTPException(404, "Unknown upload")
    return PARTIAL / f"{upload_id}.part", PARTIAL / f"{upload_id}.json"


@app.post("/api/uploads", dependencies=ADMIN)
def start_upload(req: NewUpload):
    if req.size <= 0:
        raise HTTPException(400, "The file is empty.")
    if req.size > max_upload():
        raise HTTPException(413, f"Uploads can be up to {max_upload() // 1024**2} MB. "
                                 "Trim the video or record at 1080p.")
    free = shutil.disk_usage(UPLOADS).free
    if free - req.size < DISK_RESERVE:
        raise HTTPException(507, "The server is low on disk space. Try a shorter or 1080p video.")
    upload_id = uuid.uuid4().hex
    part, meta = upload_paths(upload_id)
    part.touch()
    meta.write_text(json.dumps({"filename": req.filename, "size": req.size, "created": time.time()}))
    return {"id": upload_id, "received": 0}


@app.get("/api/uploads/{upload_id}", dependencies=ADMIN)
def upload_status(upload_id: str):
    part, meta = upload_paths(upload_id)
    if not meta.exists():
        raise HTTPException(404, "Unknown upload")
    return {"id": upload_id, "received": part.stat().st_size, **json.loads(meta.read_text())}


@app.put("/api/uploads/{upload_id}", dependencies=ADMIN)
async def put_chunk(upload_id: str, offset: int, request: Request):
    part, meta = upload_paths(upload_id)
    if not meta.exists():
        raise HTTPException(404, "Unknown upload")
    info = json.loads(meta.read_text())
    have = part.stat().st_size
    body = await request.body()
    if len(body) > MAX_CHUNK:
        raise HTTPException(413, "Chunk too large")
    if offset + len(body) <= have:          # retry of a chunk we already stored
        return {"received": have}
    if offset != have:
        raise HTTPException(409, detail={"received": have})
    if have + len(body) > info["size"]:
        raise HTTPException(400, "More data than the declared file size")
    with open(part, "ab") as fh:
        fh.write(body)
    return {"received": have + len(body)}


@app.post("/api/uploads/{upload_id}/finish", dependencies=ADMIN)
def finish_upload(upload_id: str):
    part, meta = upload_paths(upload_id)
    if not meta.exists():
        raise HTTPException(404, "Unknown upload")
    info = json.loads(meta.read_text())
    if part.stat().st_size != info["size"]:
        raise HTTPException(409, detail={"received": part.stat().st_size})

    name = Path(info["filename"]).name
    stem = re.sub(r"[^A-Za-z0-9_-]+", "_", Path(name).stem)[:40].strip("_") or "video"
    job_id = f"{stem}_{time.strftime('%Y%m%d-%H%M%S')}"
    while job_id in jobs:
        job_id += "x"
    ext = Path(name).suffix.lower() if re.fullmatch(r"\.[a-z0-9]{1,5}", Path(name).suffix.lower()) else ".mp4"
    video = UPLOADS / f"{job_id}{ext}"
    part.rename(video)
    meta.unlink()

    job = {"id": job_id, "name": Path(name).stem, "status": "queued", "stage": None, "frac": 0,
           "created": time.time(), "size": info["size"], "video": str(video)}
    with jobs_lock:
        jobs[job_id] = job
    save_job(job)
    write_meta(job_id, name=job["name"], published=False, created=job["created"])   # new scans start as drafts
    work_q.put(job_id)
    return public(job)


def sweep_partials():
    """Drop abandoned partial uploads after a day."""
    while True:
        for meta in PARTIAL.glob("*.json"):
            try:
                if time.time() - json.loads(meta.read_text())["created"] > 86400:
                    meta.with_suffix(".part").unlink(missing_ok=True)
                    meta.unlink(missing_ok=True)
            except Exception:
                pass
        time.sleep(3600)


# --------------------------------------------------------------------------- jobs + results

def visible(job_id: str, request: Request) -> bool:
    """Drafts exist only for admins."""
    return job_id in jobs and (is_admin(request) or read_meta(jobs[job_id])["published"])


def sizes_of(d: Path) -> dict:
    f, lite, tiny = d / "model.glb", d / "model.lite.glb", d / "model.tiny.glb"
    return {"full": f.stat().st_size if f.exists() else None, "lite": lite.stat().st_size if lite.exists() else None,
            "tiny": tiny.stat().st_size if tiny.exists() else None}


@app.get("/api/jobs")
def list_jobs(request: Request):
    admin = is_admin(request)
    with jobs_lock:
        js = sorted(jobs.values(), key=lambda j: j.get("created", 0), reverse=True)
    out = []
    for j in js:
        pj = public(j)
        if not admin:
            if j["status"] != "done" or not pj["published"]:
                continue
        else:
            d = OUTPUTS / j["id"]
            pj["sizes"] = sizes_of(d)
            if j["status"] == "done" and (d / "scene.json").exists():
                try:
                    ps = load_pois(d)
                    pj["zones"] = sum(1 for p in ps if p.get("kind") == "zone")
                    pj["anchors"] = sum(1 for p in ps if p.get("kind") == "anchor")
                    pj["places"] = len(ps) - pj["zones"] - pj["anchors"]
                except Exception:
                    pass
        out.append(pj)
    return out


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str, request: Request):
    if not visible(job_id, request):
        raise HTTPException(404, "No such scan")
    return public(jobs[job_id])


@app.get("/api/site")
def site():
    return {"default_scan": default_scan()}


RESULT_FILES = {"scene.json": "application/json", "points.bin": "application/octet-stream",
                "points.ply": "application/octet-stream", "mesh.ply": "application/octet-stream",
                "mesh.bin": "application/octet-stream", "model.glb": "model/gltf-binary", "model.lite.glb": "model/gltf-binary",
                "model.tiny.glb": "model/gltf-binary",
                "mesh.jpg": "image/jpeg",
                "nav.json": "application/json", "pois.json": "application/json"}


@app.get("/results/{job_id}/{name}")
def result_file(job_id: str, name: str, request: Request, download: int = 0):
    if name not in RESULT_FILES or not visible(job_id, request):
        raise HTTPException(404)
    p = OUTPUTS / job_id / name
    if not p.exists():
        raise HTTPException(404)
    filename = f"{job_id}_{name}" if download else None
    if name == "scene.json" and not download:      # tell the viewer what the two meshes weigh, before it fetches one
        sc = json.loads(p.read_text())
        full, lite = p.parent / (sc.get("model") or {}).get("file", "model.glb"), p.parent / "model.lite.glb"
        if sc.get("model") and full.exists():
            sc["model_sizes"] = {"full": full.stat().st_size, "lite": lite.stat().st_size if lite.exists() else None}
        return JSONResponse(sc, headers={"Cache-Control": "no-cache"})
    return FileResponse(p, media_type=RESULT_FILES[name], filename=filename,
                        headers={"Cache-Control": "no-cache"})


# --------------------------------------------------------------------------- map

_footprints: dict = {}


def footprint_of(d: Path) -> list:
    """Simplified walkable outline for the map, cached per nav.json version."""
    p = d / "nav.json"
    try:
        key = (str(p), p.stat().st_mtime_ns)
    except OSError:
        return []
    if key not in _footprints:
        try:
            _footprints[key] = geomod.footprint(json.loads(p.read_text()))
        except Exception:
            log.exception("footprint of %s", d)
            _footprints[key] = []
    return _footprints[key]


@app.get("/api/places")
def list_places():
    """Published, finished scans that have a geo position, for the map home page."""
    with jobs_lock:
        js = sorted(jobs.values(), key=lambda j: j.get("created", 0), reverse=True)
    out = []
    for j in js:
        meta = read_meta(j)
        if j["status"] != "done" or not meta["published"] or not meta["geo"]:
            continue
        d = OUTPUTS / j["id"]
        sz = sizes_of(d)
        n_places, area = 0, None
        try:
            n_places = sum(1 for p in load_pois(d) if p.get("kind") not in ("zone", "anchor", "landmark"))
        except Exception:
            pass
        try:
            nv = json.loads((d / "nav.json").read_text())
            area = round(nv["walkable"] * nv["cell"] ** 2, 1)
        except Exception:
            pass
        model = {}
        try:
            sc = json.loads((d / "scene.json").read_text())
            model = {"offset_y": (sc.get("model") or {}).get("offset_y", 0), "ceiling": sc.get("ceiling_height")}
        except Exception:
            pass
        out.append({"id": j["id"], "name": meta["name"], "geo": meta["geo"], "footprint": footprint_of(d), "model": model,
                    "tiny": f"/results/{j['id']}/model.tiny.glb?v={int(sz['tiny'])}" if sz["tiny"] else None,
                    "sizes": sz, "places_count": n_places, "area_m2": area})
    return out


@app.get("/api/admin/scans/{job_id}/footprint", dependencies=ADMIN)
def scan_footprint(job_id: str):
    """What the admin's Place on map dialog draws: outline, tiny model url (drafts included), model offsets."""
    known_scan(job_id)
    d = OUTPUTS / job_id
    model = {}
    try:
        sc = json.loads((d / "scene.json").read_text())
        model = {"offset_y": (sc.get("model") or {}).get("offset_y", 0), "ceiling": sc.get("ceiling_height")}
    except Exception:
        pass
    tiny = (d / "model.tiny.glb")
    return {"footprint": footprint_of(d), "model": model,
            "tiny": f"/results/{job_id}/model.tiny.glb?v={int(tiny.stat().st_mtime)}" if tiny.exists() else None}


@app.get("/map")
def map_page():
    return FileResponse(ROOT / "web" / "map.html")


# --------------------------------------------------------------------------- points of interest

CATEGORY_OF = {**dict.fromkeys(["sofa", "chair", "bench"], "seat"), "bed": "bed",
               **dict.fromkeys(["table", "desk", "counter"], "table"),
               **dict.fromkeys(["cabinet", "bookshelf"], "storage"),
               **dict.fromkeys(["tv", "laptop", "keyboard"], "screen"),
               **dict.fromkeys(["toilet", "sink", "bathtub"], "washroom"),
               **dict.fromkeys(["refrigerator", "oven", "washing machine"], "kitchen"),
               "door": "door"}
pois_lock = threading.Lock()


class Poi(BaseModel):
    id: str | None = None
    name: str
    category: str = "other"
    aliases: list[str] = []
    pos: list[float] | None = None
    object: bool | None = None               # a place on a thing (a desk, a lift) rather than on the floor
    source: str | None = None                # "ai" for a place that came from auto-label
    kind: str | None = None                  # "zone" for a named floor area, "anchor" for a printed AR marker
    yaw: float | None = None                 # anchor only: the way the marker faces, atan2(dx, dz) in the floor plane
    polygon: list[list[float]] | None = None  # zone outline, [[x, z], ...]
    a: list[float] | None = None             # landmark only: two points [x, y, z] on a known big feature (a door)
    b: list[float] | None = None
    hint: str | None = None                  # landmark only: how to recognise it
    photo: str | None = None                 # landmark only: data:image/jpeg;base64,... snapshot with A and B marked


def scan_dir(job_id: str, request: Request | None = None) -> Path:
    if job_id not in jobs or (request is not None and not visible(job_id, request)) or not (OUTPUTS / job_id / "scene.json").exists():
        raise HTTPException(404, "No such scan")
    return OUTPUTS / job_id


LANDMARK_SPAN = (0.3, 20.0)                  # allowed horizontal distance A to B, metres
MAX_PHOTO = 120 * 1024                       # characters of the data URL
SCAN_MARGIN = 1.0                            # metres a landmark point may sit outside the scan's bounds


def clean_landmark(d: Path, poi: Poi) -> tuple[dict, list[float]]:
    """Validate a landmark (two points, optional hint and photo): its stored fields and its midpoint."""
    pts = []
    for name, v in (("a", poi.a), ("b", poi.b)):
        if not v or len(v) != 3 or not all(math.isfinite(float(c)) for c in v):
            raise HTTPException(400, f"Landmark point {name.upper()} must be three numbers [x, y, z].")
        pts.append([round(float(c), 3) for c in v])
    try:
        bb = json.loads((d / "scene.json").read_text())["bounds"]
        lo, hi = bb["min"], bb["max"]
    except (OSError, KeyError, ValueError):
        lo = hi = None
    if lo and hi:
        for name, p in zip("AB", pts):
            if any(p[i] < lo[i] - SCAN_MARGIN or p[i] > hi[i] + SCAN_MARGIN for i in range(3)):
                raise HTTPException(400, f"Landmark point {name} is outside the scan.")
    span = math.hypot(pts[1][0] - pts[0][0], pts[1][2] - pts[0][2])
    if not LANDMARK_SPAN[0] <= span <= LANDMARK_SPAN[1]:
        raise HTTPException(400, f"A and B must be {LANDMARK_SPAN[0]} to {LANDMARK_SPAN[1]:g} m apart, they are {span:.2f} m.")
    out = {"kind": "landmark", "a": pts[0], "b": pts[1], "hint": (poi.hint or "").strip()[:120] or None}
    if poi.photo:
        head = "data:image/jpeg;base64,"
        if not poi.photo.startswith(head) or len(poi.photo) > MAX_PHOTO:
            raise HTTPException(400, "The photo must be a JPEG data URL under 120 KB.")
        try:
            raw = base64.b64decode(poi.photo[len(head):], validate=True)
        except ValueError:
            raise HTTPException(400, "The photo isn't valid base64.") from None
        if raw[:3] != b"\xff\xd8\xff":
            raise HTTPException(400, "The photo isn't a JPEG.")
        out["photo"] = poi.photo
    return {k: v for k, v in out.items() if v is not None}, [round((pts[0][i] + pts[1][i]) / 2, 3) for i in range(3)]


def auto_pois(d: Path) -> list[dict]:
    """One per doorway in the walls, one per detected furniture box."""
    sc = json.loads((d / "scene.json").read_text())
    out = []
    for w in sc["walls"]:
        L = ((w["x2"] - w["x1"]) ** 2 + (w["z2"] - w["z1"]) ** 2) ** 0.5 or 1
        for t0, t1 in w.get("openings") or []:
            t = (t0 + t1) / 2 / L
            out.append({"id": f"door-{len(out) + 1}", "name": f"Door {len(out) + 1}", "category": "door",
                        "aliases": ["doorway", "entrance", "exit"], "auto": True,
                        "pos": [round(w["x1"] + (w["x2"] - w["x1"]) * t, 3), 0.0,
                                round(w["z1"] + (w["z2"] - w["z1"]) * t, 3)]})
    seen: dict[str, int] = {}
    for o in sc.get("objects", []):
        n = seen[o["label"]] = seen.get(o["label"], 0) + 1
        cx, cy, cz = o["center"]
        out.append({"id": f"obj-{len(out) + 1}", "name": f"{o['label'].capitalize()}{f' {n}' if n > 1 else ''}",
                    "category": CATEGORY_OF.get(o["label"], "other"), "aliases": [o["label"]], "auto": True,
                    "object": True, "pos": [round(cx, 3), round(cy + o["size"][1] / 2, 3), round(cz, 3)]})
    return out


def load_pois(d: Path) -> list[dict]:
    p = d / "pois.json"
    return json.loads(p.read_text()) if p.exists() else auto_pois(d)


def save_pois(d: Path, pois: list[dict]):
    # once written the list is the user's: auto places become ordinary ones that can be edited and deleted
    pois = [{k: v for k, v in p.items() if k != "auto"} for p in pois]
    tmp = d / "pois.json.tmp"
    tmp.write_text(json.dumps(pois, indent=1))
    tmp.replace(d / "pois.json")


@app.get("/api/scans/{job_id}/pois")
def get_pois(job_id: str, request: Request):
    return load_pois(scan_dir(job_id, request))


@app.post("/api/scans/{job_id}/pois", dependencies=ADMIN)
def put_poi(job_id: str, poi: Poi):
    d = scan_dir(job_id)
    name = poi.name.strip()[:60]
    zone = poi.kind == "zone" or poi.polygon is not None
    anchor = poi.kind == "anchor" and not zone
    landmark = poi.kind == "landmark" and not zone
    if poi.kind not in (None, "", "place", "zone", "anchor", "landmark"):
        raise HTTPException(400, "kind must be \"zone\", \"anchor\", \"landmark\" or left out.")
    if not name:
        raise HTTPException(400, "A place needs a name.")
    extra = {}
    if zone:
        if poi.polygon is None:
            raise HTTPException(400, "A zone needs an outline (polygon).")
        try:
            poly = zones.clean_polygon(poi.polygon)
        except ValueError as e:
            raise HTTPException(400, str(e)) from None
        lx, lz = zones.label_point(poly)
        if poi.pos and len(poi.pos) == 3 and zones.contains(poly, poi.pos[0], poi.pos[2]):
            lx, lz = poi.pos[0], poi.pos[2]           # the client's label point, when it is inside
        extra = {"kind": "zone", "polygon": poly}
        pos = [lx, 0.0, lz]
    elif landmark:
        extra, pos = clean_landmark(d, poi)
    else:
        if not poi.pos or len(poi.pos) != 3:
            raise HTTPException(400, "A place needs a name and a position.")
        pos = poi.pos
        if anchor:
            if poi.yaw is None or not math.isfinite(poi.yaw):
                raise HTTPException(400, "An AR marker needs the direction it faces (yaw).")
            extra = {"kind": "anchor", "yaw": round(poi.yaw, 4)}
    if not all(math.isfinite(float(v)) for v in pos):
        raise HTTPException(400, "The position must be numbers.")
    with pois_lock:
        pois = load_pois(d)
        old = next((p for p in pois if p["id"] == poi.id), None) if poi.id else None
        base = {k: v for k, v in (old or {}).items() if k not in ("kind", "polygon", "object", "yaw")} if zone \
            else {k: v for k, v in (old or {}).items() if k not in ("kind", "polygon", "yaw", "a", "b", "hint", "photo")}
        new = {**base, "id": poi.id or uuid.uuid4().hex[:8], "name": name,
               "category": re.sub(r"[^a-z]", "", poi.category.lower())[:20] or "other",
               "aliases": [a.strip()[:40] for a in poi.aliases if a.strip()][:10],
               "pos": [round(float(v), 3) for v in pos], **extra}
        if poi.object and not zone:
            new["object"] = True
        if poi.source in ("ai", "manual"):
            new["source"] = poi.source
        pois = [new if p is old else p for p in pois] if old else pois + [new]
        save_pois(d, pois)
    return new


@app.delete("/api/scans/{job_id}/pois/{poi_id}", dependencies=ADMIN)
def delete_poi(job_id: str, poi_id: str):
    d = scan_dir(job_id)
    with pois_lock:
        pois = load_pois(d)
        if not any(p["id"] == poi_id for p in pois):
            raise HTTPException(404, "No such place")
        save_pois(d, [p for p in pois if p["id"] != poi_id])
    return {"ok": True}


# --------------------------------------------------------------------------- voice search

MAX_AUDIO = 2 * 1024**2           # ~6 s of opus is ~50 KB; this leaves room for wav
AUDIO_TYPES = {"audio/webm", "video/webm", "audio/ogg", "audio/mp4", "video/mp4", "audio/aac",
               "audio/wav", "audio/wave", "audio/x-wav", "audio/vnd.wave"}


@app.post("/api/transcribe")
async def transcribe(request: Request):
    ctype = request.headers.get("content-type", "").split(";")[0].strip().lower()
    if ctype not in AUDIO_TYPES:
        raise HTTPException(415, "Send webm, ogg, mp4 or wav audio")
    if int(request.headers.get("content-length") or 0) > MAX_AUDIO:
        raise HTTPException(413, "Recording too long")
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > MAX_AUDIO:
            raise HTTPException(413, "Recording too long")
    if not data:
        raise HTTPException(400, "No audio")
    t = time.time()
    try:
        text = await run_in_threadpool(asr.transcribe, bytes(data))
    except ValueError:
        raise HTTPException(400, "Could not read that audio")
    except TimeoutError:
        raise HTTPException(503, "Busy, try again")
    return {"text": text, "seconds": round(time.time() - t, 2)}


# --------------------------------------------------------------------------- admin: scans

class ScanPatch(BaseModel):
    name: str | None = None
    published: bool | None = None
    geo: dict | None = None          # {lat, lng, heading_deg, scale?}; send null to take the scan off the map


class DefaultScan(BaseModel):
    scan: str


def known_scan(job_id: str) -> dict:
    if job_id not in jobs:
        raise HTTPException(404, "No such scan")
    return jobs[job_id]


@app.patch("/api/admin/scans/{job_id}", dependencies=ADMIN)
def patch_scan(job_id: str, body: ScanPatch):
    job = known_scan(job_id)
    ch = {}
    if body.name is not None:
        name = body.name.strip()[:80]
        if not name:
            raise HTTPException(400, "A scan needs a name.")
        ch["name"] = name
    if body.published is not None:
        if body.published and job["status"] != "done":
            raise HTTPException(409, "Only finished scans can be published.")
        if not body.published and job_id == default_scan():
            raise HTTPException(409, "This is the default scan. Make another scan the default first.")
        ch["published"] = body.published
    if "geo" in body.model_fields_set:
        if body.geo is None:
            ch["geo"] = None
        else:
            try:
                ch["geo"] = geomod.clean_geo(body.geo)
            except ValueError as e:
                raise HTTPException(400, str(e))
    if ch:
        write_meta(job_id, **ch)
    return public(jobs[job_id])


@app.post("/api/admin/default", dependencies=ADMIN)
def set_default(body: DefaultScan):
    job = known_scan(body.scan)
    if job["status"] != "done" or not read_meta(job)["published"]:
        raise HTTPException(409, "Publish the scan before making it the default.")
    tmp = OUTPUTS / "site.json.tmp"
    tmp.write_text(json.dumps({"default_scan": body.scan}))
    tmp.replace(OUTPUTS / "site.json")
    return {"default_scan": body.scan}


@app.delete("/api/admin/scans/{job_id}", dependencies=ADMIN)
def delete_scan(job_id: str):
    job = known_scan(job_id)
    if job_id == default_scan():
        raise HTTPException(409, "This is the default scan. Make another scan the default first.")
    if job["status"] in ("queued", "running"):
        raise HTTPException(409, "This scan is still processing.")
    with jobs_lock:
        jobs.pop(job_id, None)
    shutil.rmtree(OUTPUTS / job_id, ignore_errors=True)
    if job.get("video"):
        Path(job["video"]).unlink(missing_ok=True)
    return {"ok": True}


@app.post("/api/admin/scans/{job_id}/rebuild-nav", dependencies=ADMIN)
async def rebuild_nav(job_id: str):
    from roomkit import nav as navmod
    d = scan_dir(job_id)
    if not (d / "points.bin").exists():
        raise HTTPException(409, "This scan has no point cloud to build a walkable map from.")
    nv = await run_in_threadpool(navmod.rebuild, d)
    return {"walkable_m2": round(nv["walkable"] * nv["cell"] ** 2, 1)}


# --------------------------------------------------------------------------- nav edits

MAX_NAV_EDITS = 50


class NavEdits(BaseModel):
    open: list[dict] = []
    block: list[dict] = []


def clean_nav_edits(d: Path, body: NavEdits) -> dict:
    """Validate hand edits of the walkable map: finite points near the scan, at most 50 items, valid polygons."""
    from roomkit import nav as navmod
    if len(body.open) + len(body.block) > MAX_NAV_EDITS:
        raise HTTPException(400, f"At most {MAX_NAV_EDITS} edits per scan.")
    try:
        bb = json.loads((d / "scene.json").read_text())["bounds"]
        lo, hi = [bb["min"][0], bb["min"][2]], [bb["max"][0], bb["max"][2]]
    except (OSError, KeyError, ValueError, TypeError):
        lo = hi = None

    def pt(p, what):
        if not isinstance(p, (list, tuple)) or len(p) != 2:
            raise HTTPException(400, f"{what} must be [x, z].")
        try:
            v = [round(float(c), 3) for c in p]
        except (TypeError, ValueError):
            raise HTTPException(400, f"{what} must be numbers.") from None
        if not all(math.isfinite(c) for c in v):
            raise HTTPException(400, f"{what} must be finite numbers.")
        if lo and any(v[i] < lo[i] - SCAN_MARGIN or v[i] > hi[i] + SCAN_MARGIN for i in range(2)):
            raise HTTPException(400, f"{what} is outside the scan.")
        return v

    out = {"open": [], "block": []}
    for o in body.open:
        a, b = pt(o.get("a"), "A doorway point"), pt(o.get("b"), "A doorway point")
        if math.hypot(a[0] - b[0], a[1] - b[1]) < 0.1:
            raise HTTPException(400, "A doorway needs two points at least 10 cm apart.")
        try:
            w = float(o.get("width", 1.0))
        except (TypeError, ValueError):
            raise HTTPException(400, "The doorway width must be a number.") from None
        out["open"].append({"id": str(o.get("id") or uuid.uuid4().hex[:8])[:16], "a": a, "b": b,
                            "width": round(navmod.clamp_width(w), 2)})
    for bl in body.block:
        raw = bl.get("polygon")
        for p in raw if isinstance(raw, list) else []:
            pt(p, "A corner")
        try:
            poly = zones.clean_polygon(raw)
        except ValueError as e:
            raise HTTPException(400, str(e).replace("zone", "blocked area").replace("Zone", "Blocked area")) from None
        out["block"].append({"id": str(bl.get("id") or uuid.uuid4().hex[:8])[:16], "polygon": poly})
    return out


@app.get("/api/scans/{job_id}/nav-edits", dependencies=ADMIN)
def get_nav_edits(job_id: str):
    from roomkit import nav as navmod
    return navmod.load_edits(scan_dir(job_id))


@app.put("/api/admin/scans/{job_id}/nav-edits", dependencies=ADMIN)
async def put_nav_edits(job_id: str, body: NavEdits):
    from roomkit import nav as navmod
    d = scan_dir(job_id)
    if not (d / "points.bin").exists():
        raise HTTPException(409, "This scan has no point cloud to build a walkable map from.")
    edits = clean_nav_edits(d, body)
    try:
        before = json.loads((d / "nav.json").read_text())
        before_m2 = before["walkable"] * before["cell"] ** 2
    except (OSError, KeyError, ValueError):
        before_m2 = 0.0
    tmp = d / "nav_edits.json.tmp"
    tmp.write_text(json.dumps(edits, indent=1))
    tmp.replace(d / "nav_edits.json")
    nv = await run_in_threadpool(navmod.rebuild, d)
    return {"walkable_m2": round(nv["walkable"] * nv["cell"] ** 2, 1), "before_m2": round(before_m2, 1), **edits}


@app.post("/api/admin/scans/{job_id}/compress", dependencies=ADMIN)
async def compress_scan(job_id: str, tiny_only: int = 0):
    """Build model.lite.glb and model.tiny.glb; ?tiny_only=1 rebuilds just the map model."""
    from roomkit import compress
    d = scan_dir(job_id)
    if not (d / "model.glb").exists():
        raise HTTPException(409, "This scan has no model to compress.")
    out = await run_in_threadpool(compress.tiny_model if tiny_only else compress.compress_model, d)
    if out is None:
        raise HTTPException(500, "Could not make the model. Node (npx) is needed on the server.")
    return sizes_of(d)


# --------------------------------------------------------------------------- label vocabulary

DEFAULT_LABELS = [
    ("Main hall", "hall"), ("Lobby", "hall"), ("Reception", "info"), ("Corridor", "corridor"),
    ("Entrance", "door"), ("Exit", "exit"), ("Stairs", "stairs"), ("Lift", "lift"),
    ("Restroom", "washroom"), ("Office", "room"), ("Meeting room", "meeting"), ("Classroom", "room"),
    ("Lab", "room"), ("Cafeteria", "kitchen"), ("Store room", "storage"), ("Seating area", "seat"),
    ("Stage", "other"), ("Help desk", "info")]


class LabelItem(BaseModel):
    name: str
    category: str = "other"
    note: str = ""


class LabelList(BaseModel):
    labels: list[LabelItem]


def clean_labels(items) -> list[dict]:
    out, seen = [], set()
    for it in items[:80]:
        name = it.name.strip()[:40]
        if not name or name.lower() in seen:
            continue
        seen.add(name.lower())
        out.append({"name": name, "category": re.sub(r"[^a-z]", "", it.category.lower())[:20] or "other",
                    "note": it.note.strip()[:120]})
    return out


def load_labels(d: Path) -> list[dict]:
    try:
        return json.loads((d / "labels.json").read_text())["labels"]
    except (OSError, ValueError, KeyError):
        return [{"name": n, "category": c, "note": ""} for n, c in DEFAULT_LABELS]


@app.get("/api/scans/{job_id}/labels")
def get_labels(job_id: str, request: Request):
    return {"labels": load_labels(scan_dir(job_id, request))}


@app.put("/api/scans/{job_id}/labels", dependencies=ADMIN)
def put_labels(job_id: str, body: LabelList):
    d = scan_dir(job_id)
    labels = clean_labels(body.labels)
    (d / "labels.json").write_text(json.dumps({"labels": labels}, indent=1))
    return {"labels": labels}


# --------------------------------------------------------------------------- auto-label

def nav_regions(d: Path) -> tuple[dict, list[dict]]:
    if not (d / "nav.json").exists():
        raise HTTPException(409, "This scan has no walkable map yet. Rebuild the nav first.")
    nav, sc = autolabel.load(d)
    return nav, autolabel.regions(nav, sc)


@app.get("/api/admin/scans/{job_id}/regions", dependencies=ADMIN)
def get_regions(job_id: str):
    d = scan_dir(job_id)
    nav, regs = nav_regions(d)
    return {"regions": regs, "max_images": llm.max_images(), "fake": llm.is_fake(),
            "nav": {"origin": nav["origin"], "cell": nav["cell"], "w": nav["w"], "h": nav["h"]}}


class AutoImage(BaseModel):
    name: str = ""
    region: int | None = None            # the region an eye-level view looks at; none for the top-down plan
    data: str


class AutoLabelReq(BaseModel):
    images: list[AutoImage] = []
    mapping: dict = {}                   # {origin: [x, z] of pixel 0,0, mpp: metres per pixel, width, height}
    labels: list[LabelItem] = []


MIN_CONF = 0.4


def propose(regs, raw, labels, mapping, nav, existing) -> tuple[list[dict], int]:
    """Turn a model answer into proposals: validated labels, world coordinates, snapped places, deduped."""
    vocab = {l["name"].lower(): l for l in labels}
    props, dropped = [], 0
    answers = {}
    for a in raw.get("regions") or []:
        if isinstance(a, dict) and isinstance(a.get("id"), (int, float)):
            answers[int(a["id"])] = a
    zone_polys = [p["polygon"] for p in existing if p.get("kind") == "zone" and p.get("polygon")]
    for r in regs:
        a = answers.get(r["id"])
        if not a:
            continue
        conf = llm.num(a.get("confidence"))
        lab = str(a.get("label") or "").strip()
        sug = str(a.get("suggested_label") or "").strip()[:40]
        entry = vocab.get(lab.lower())
        suggested = False
        if entry:
            name, cat = entry["name"], entry["category"]
        elif sug or lab:
            name, cat, suggested = (sug or lab)[:40], "room", True
        else:
            dropped += 1
            continue
        if conf < MIN_CONF or any(autolabel.iou(r["polygon"], z) > 0.5 for z in zone_polys):
            dropped += 1
            continue
        lx, lz = r["label_point"]
        props.append({"pid": f"r{r['id']}", "kind": "zone", "name": name, "category": cat, "confidence": round(conf, 2),
                      "reason": str(a.get("reason") or "")[:300], "suggested": suggested,
                      "polygon": r["polygon"], "pos": [lx, 0.0, lz], "region": r["id"]})
    ox, oz = (mapping.get("origin") or [0, 0])[:2]
    mpp = llm.num(mapping.get("mpp"), 0.0)
    pts = [(p["pos"][0], p["pos"][2], p["name"].lower(), p.get("category")) for p in existing if p.get("kind") != "zone"]
    for i, a in enumerate(raw.get("places") or []):
        if not isinstance(a, dict) or mpp <= 0:
            continue
        conf = llm.num(a.get("confidence"))
        name = str(a.get("label") or "").strip()[:40]
        if not name or conf < MIN_CONF:
            dropped += 1
            continue
        x, z = ox + llm.num(a.get("x_px")) * mpp, oz + llm.num(a.get("y_px")) * mpp
        entry = vocab.get(name.lower())
        cat = entry["category"] if entry else re.sub(r"[^a-z]", "", str(a.get("category") or "").lower())[:20] or "other"
        near = autolabel.snap_walkable(nav, x, z, 1.5)
        obj = near is None
        if near:
            x, z = near
        if any(math.hypot(x - px, z - pz) < 1.0 and (n == name.lower() or c == cat) for px, pz, n, c in pts):
            dropped += 1
            continue
        pts.append((x, z, name.lower(), cat))
        props.append({"pid": f"p{i + 1}", "kind": "place", "name": name, "category": cat, "confidence": round(conf, 2),
                      "reason": "", "suggested": False, "pos": [round(x, 3), 1.0 if obj else 0.0, round(z, 3)],
                      **({"object": True} if obj else {})})
    return props, dropped


@app.post("/api/admin/scans/{job_id}/autolabel", dependencies=ADMIN)
def autolabel_scan(job_id: str, req: AutoLabelReq):
    d = scan_dir(job_id)
    nav, regs = nav_regions(d)
    if not regs:
        raise HTTPException(409, "No rooms were found in this scan's walkable map.")
    labels = clean_labels(req.labels) or load_labels(d)
    for im in req.images:
        if not im.data.startswith("data:image/") or len(im.data) > 8_000_000:
            raise HTTPException(400, "Images must be data URLs under 6 MB.")
    top = [i for i in req.images if i.region is None][:1]
    area = {r["id"]: r["area"] for r in regs}
    views = sorted((i for i in req.images if i.region in area), key=lambda i: -area[i.region])
    chosen = (top + views)[:llm.max_images()]
    imgs = [{"name": i.name, "data": i.data,
             "caption": "Top-down plan with numbered regions." if i.region is None
             else f"Eye-level view inside region {i.region}."} for i in chosen]
    if not llm.is_fake() and not top:
        raise HTTPException(400, "The top-down image is missing.")
    try:
        raw = llm.label(imgs, regs, autolabel.region_table(regs), labels, req.mapping)
    except llm.LabelError as e:
        raise HTTPException(e.status if e.status in (429, 503, 504) else 502, str(e)) from None
    props, dropped = propose(regs, raw, labels, req.mapping, nav, load_pois(d))
    return {"proposals": props, "dropped": dropped, "images_used": len(imgs),
            "provider": "fake" if llm.is_fake() else os.environ.get("LABEL_MODEL", llm.DEFAULT_MODEL)}


# --------------------------------------------------------------------------- pages

ADMIN_HEADERS = {"X-Robots-Tag": "noindex", "Cache-Control": "no-store"}


@app.get("/admin")
@app.get("/admin/")
def admin_page():
    return FileResponse(ROOT / "web" / "admin" / "index.html", headers=ADMIN_HEADERS)


@app.get("/admin/edit")
def admin_edit_page():
    return FileResponse(ROOT / "web" / "index.html", headers=ADMIN_HEADERS)


app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="web")


@app.on_event("startup")
def startup():
    if not admin_password():
        log.warning("ADMIN_PASSWORD is not set: the admin panel and every write endpoint are disabled (503).")
    load_jobs()
    threading.Thread(target=worker, daemon=True).start()
    threading.Thread(target=sweep_partials, daemon=True).start()


if __name__ == "__main__":
    import argparse

    import uvicorn

    ap = argparse.ArgumentParser()
    ap.add_argument("--host", default="127.0.0.1")
    ap.add_argument("--port", type=int, default=8000)
    a = ap.parse_args()
    uvicorn.run(app, host=a.host, port=a.port)
