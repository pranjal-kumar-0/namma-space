"""Web app: upload a room video, watch progress, view the structured 3D room.

Run:  .venv/bin/python server.py [--host 127.0.0.1] [--port 8000]

Uploads are chunked (Cloudflare tunnels reject request bodies over 100 MB) and resumable:
  POST /api/uploads                      {filename, size}  -> {id, received}
  PUT  /api/uploads/{id}?offset=N        raw chunk bytes   -> {received}
  POST /api/uploads/{id}/finish                            -> job
Points of interest per scan (outputs/<id>/pois.json, auto doors + furniture until first saved):
  GET /api/scans/{id}/pois   POST /api/scans/{id}/pois  {id?, name, category, aliases, pos}
  zones (named floor areas) are POSTed with kind "zone" and polygon [[x, z], ...]; pos is then optional
  DELETE /api/scans/{id}/pois/{poi_id}
Voice search fallback, for browsers without a working Web Speech API (Firefox, Brave):
  POST /api/transcribe   raw audio body (webm/ogg/mp4/wav, <= 2 MB) -> {text}
Jobs run one at a time in a worker thread. Job state lives in outputs/<id>/status.json,
so queued/running jobs are picked up again after a restart.
"""

import json
import math
import queue
import re
import shutil
import threading
import time
import traceback
import uuid
from pathlib import Path

from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

import pipeline
from roomkit import asr, zones

ROOT = Path(__file__).parent
OUTPUTS = ROOT / "outputs"
UPLOADS = ROOT / "assets"
PARTIAL = UPLOADS / ".partial"
for d in (OUTPUTS, UPLOADS, PARTIAL):
    d.mkdir(exist_ok=True)

MAX_UPLOAD = 2 * 1024**3          # 2 GB per video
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


def public(job: dict) -> dict:
    j = {k: v for k, v in job.items() if k != "video"}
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


@app.post("/api/uploads")
def start_upload(req: NewUpload):
    if req.size <= 0:
        raise HTTPException(400, "The file is empty.")
    if req.size > MAX_UPLOAD:
        raise HTTPException(413, f"Videos can be up to {MAX_UPLOAD // 1024**3} GB. "
                                 "Trim it or record at 1080p.")
    free = shutil.disk_usage(UPLOADS).free
    if free - req.size < DISK_RESERVE:
        raise HTTPException(507, "The server is low on disk space. Try a shorter or 1080p video.")
    upload_id = uuid.uuid4().hex
    part, meta = upload_paths(upload_id)
    part.touch()
    meta.write_text(json.dumps({"filename": req.filename, "size": req.size, "created": time.time()}))
    return {"id": upload_id, "received": 0}


@app.get("/api/uploads/{upload_id}")
def upload_status(upload_id: str):
    part, meta = upload_paths(upload_id)
    if not meta.exists():
        raise HTTPException(404, "Unknown upload")
    return {"id": upload_id, "received": part.stat().st_size, **json.loads(meta.read_text())}


@app.put("/api/uploads/{upload_id}")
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


@app.post("/api/uploads/{upload_id}/finish")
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

@app.get("/api/jobs")
def list_jobs():
    with jobs_lock:
        js = sorted(jobs.values(), key=lambda j: j.get("created", 0), reverse=True)
    return [public(j) for j in js]


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str):
    if job_id not in jobs:
        raise HTTPException(404, "No such scan")
    return public(jobs[job_id])


RESULT_FILES = {"scene.json": "application/json", "points.bin": "application/octet-stream",
                "points.ply": "application/octet-stream", "mesh.ply": "application/octet-stream",
                "mesh.bin": "application/octet-stream", "model.glb": "model/gltf-binary", "model.lite.glb": "model/gltf-binary",
                "mesh.jpg": "image/jpeg",
                "nav.json": "application/json", "pois.json": "application/json"}


@app.get("/results/{job_id}/{name}")
def result_file(job_id: str, name: str, download: int = 0):
    if name not in RESULT_FILES or job_id not in jobs:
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
    kind: str | None = None                  # "zone" for a named floor area, "anchor" for a printed AR marker
    yaw: float | None = None                 # anchor only: the way the marker faces, atan2(dx, dz) in the floor plane
    polygon: list[list[float]] | None = None  # zone outline, [[x, z], ...]


def scan_dir(job_id: str) -> Path:
    if job_id not in jobs or not (OUTPUTS / job_id / "scene.json").exists():
        raise HTTPException(404, "No such scan")
    return OUTPUTS / job_id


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
def get_pois(job_id: str):
    return load_pois(scan_dir(job_id))


@app.post("/api/scans/{job_id}/pois")
def put_poi(job_id: str, poi: Poi):
    d = scan_dir(job_id)
    name = poi.name.strip()[:60]
    zone = poi.kind == "zone" or poi.polygon is not None
    anchor = poi.kind == "anchor" and not zone
    if poi.kind not in (None, "", "place", "zone", "anchor"):
        raise HTTPException(400, "kind must be \"zone\", \"anchor\" or left out.")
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
            else {k: v for k, v in (old or {}).items() if k not in ("kind", "polygon", "yaw")}
        new = {**base, "id": poi.id or uuid.uuid4().hex[:8], "name": name,
               "category": re.sub(r"[^a-z]", "", poi.category.lower())[:20] or "other",
               "aliases": [a.strip()[:40] for a in poi.aliases if a.strip()][:10],
               "pos": [round(float(v), 3) for v in pos], **extra}
        pois = [new if p is old else p for p in pois] if old else pois + [new]
        save_pois(d, pois)
    return new


@app.delete("/api/scans/{job_id}/pois/{poi_id}")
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


app.mount("/", StaticFiles(directory=ROOT / "web", html=True), name="web")


@app.on_event("startup")
def startup():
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
