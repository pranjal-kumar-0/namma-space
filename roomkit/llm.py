"""Name regions and spot places with a vision model, over any OpenAI-compatible chat-completions endpoint.

Plain HTTP with urllib, no SDK. Configuration comes from the environment, read per call:
  LABEL_API_BASE   default https://generativelanguage.googleapis.com/v1beta/openai (Google AI Studio)
                   Groq: https://api.groq.com/openai/v1   OpenRouter: https://openrouter.ai/api/v1
  LABEL_API_KEY    the key for that service
  LABEL_MODEL      default gemini-2.5-flash   (Groq: qwen/qwen3.8-27b, a vision model)
  LABEL_PROVIDER   "fake" answers deterministically without any network, for tests and demos
  LABEL_MAX_IMAGES default 4, how many images one request may carry (Groq allows about 5; its free tier
                   is 8000 tokens a minute and an image costs about 1300)
The model only decides what each region is; the geometry (outlines, doors) comes from roomkit.autolabel."""

import json
import math
import os
import re
import urllib.error
import urllib.request

DEFAULT_BASE = "https://generativelanguage.googleapis.com/v1beta/openai"
DEFAULT_MODEL = "gemini-2.5-flash"
TIMEOUT = 120


class LabelError(Exception):
    """An error whose message is fit to show to the admin."""

    def __init__(self, message: str, status: int = 502):
        super().__init__(message)
        self.status = status


def max_images() -> int:
    try:
        return max(1, int(os.environ.get("LABEL_MAX_IMAGES", "4")))
    except ValueError:
        return 4


def is_fake() -> bool:
    return os.environ.get("LABEL_PROVIDER", "").strip().lower() == "fake"


SCHEMA = {
    "type": "object",
    "properties": {
        "regions": {"type": "array", "items": {"type": "object", "properties": {
            "id": {"type": "integer"},
            "label": {"type": "string", "description": "One label from the list, or an empty string"},
            "suggested_label": {"type": "string", "description": "A better name when nothing in the list fits, else empty"},
            "confidence": {"type": "number"},
            "reason": {"type": "string"}},
            "required": ["id", "label", "suggested_label", "confidence", "reason"], "additionalProperties": False}},
        "places": {"type": "array", "items": {"type": "object", "properties": {
            "label": {"type": "string"}, "category": {"type": "string"},
            "x_px": {"type": "number"}, "y_px": {"type": "number"}, "confidence": {"type": "number"}},
            "required": ["label", "category", "x_px", "y_px", "confidence"], "additionalProperties": False}},
    },
    "required": ["regions", "places"], "additionalProperties": False,
}


def build_messages(images: list[dict], region_table: str, labels: list[dict], mapping: dict) -> list[dict]:
    """images: [{name, caption, data}] where data is a data: URL. Returns OpenAI chat messages."""
    vocab = "\n".join(f"- {l['name']}" + (f" ({l['note']})" if l.get("note") else "") for l in labels)
    w, h = mapping.get("width"), mapping.get("height")
    text = (
        "You label the rooms of an indoor space from a 3D scan, for a wayfinding map.\n"
        "The first image is a top-down plan. Every region is outlined and carries a big number. "
        "The images after it are eye-level views, each captioned with the region it shows.\n\n"
        f"Allowed labels:\n{vocab}\n\n"
        f"Regions (measured, trust these numbers):\n{region_table}\n\n"
        "Task 1: for every region id give exactly one label copied from the allowed list, or an empty label if "
        "none fits. If you are confident of a better name, put it in suggested_label. Give confidence 0 to 1 and "
        "a short reason that cites what you can see.\n"
        f"Task 2: list point features visible in the top-down image (doors, stairs, lifts, desks, counters) as "
        f"places with pixel coordinates x_px, y_px in the top-down image"
        + (f" ({w} x {h} px)" if w and h else "") + ". Use category words such as door, exit, stairs, lift, table, "
        "info, other. Only list what you can actually see.\n"
        'Answer with JSON only: {"regions":[{"id":1,"label":"","suggested_label":"","confidence":0.0,"reason":""}],'
        '"places":[{"label":"","category":"","x_px":0,"y_px":0,"confidence":0.0}]}')
    content: list[dict] = [{"type": "text", "text": text}]
    for im in images:
        content.append({"type": "text", "text": im.get("caption") or im.get("name", "")})
        content.append({"type": "image_url", "image_url": {"url": im["data"]}})
    return [{"role": "user", "content": content}]


def _post(url: str, key: str, body: dict) -> dict:
    req = urllib.request.Request(url, json.dumps(body).encode(), {
        "Content-Type": "application/json", "Authorization": f"Bearer {key}", "User-Agent": "trailo/1"})
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", "replace")[:500]
        raise _Http(e.code, detail, dict(e.headers.items())) from None
    except (urllib.error.URLError, TimeoutError, OSError) as e:
        raise LabelError(f"Could not reach the model service ({getattr(e, 'reason', e)}).", 504) from None


class _Http(Exception):
    def __init__(self, status: int, detail: str, headers: dict | None = None):
        super().__init__(f"{status}: {detail}")
        self.status, self.detail = status, detail
        self.headers = {k.lower(): v for k, v in (headers or {}).items()}


def parse_json(text: str) -> dict:
    """The model's reply as a dict, tolerating code fences and chatter around the object."""
    t = (text or "").strip()
    t = re.sub(r"^```(?:json)?\s*|\s*```$", "", t, flags=re.I).strip()
    for cand in (t, t[t.find("{"): t.rfind("}") + 1] if "{" in t else ""):
        try:
            v = json.loads(cand)
            if isinstance(v, dict):
                return v
        except ValueError:
            pass
    raise LabelError("The model did not return valid JSON. Try again.")


def complete(messages: list[dict]) -> dict:
    """Send one chat completion and return the parsed JSON answer. Tries response_format json_schema, then
    json_object when the service rejects that with a 400, then no response_format at all."""
    key = os.environ.get("LABEL_API_KEY", "").strip()
    if not key:
        raise LabelError("No API key is set. Add LABEL_API_KEY to the server's environment or .env file.", 503)
    base = os.environ.get("LABEL_API_BASE", DEFAULT_BASE).strip().rstrip("/")
    model = os.environ.get("LABEL_MODEL", DEFAULT_MODEL).strip() or DEFAULT_MODEL
    formats = [{"type": "json_schema", "json_schema": {"name": "labels", "strict": True, "schema": SCHEMA}},
               {"type": "json_object"}, None]
    for i, fmt in enumerate(formats):
        body = {"model": model, "messages": messages, "temperature": 0.1, "max_tokens": 1500}
        if fmt:
            body["response_format"] = fmt
        try:
            resp = _post(f"{base}/chat/completions", key, body)
        except _Http as e:
            if e.status == 400 and i < len(formats) - 1:
                continue
            raise _friendly(e) from None
        try:
            choice = resp["choices"][0]
        except (KeyError, IndexError, TypeError):
            raise LabelError("The model service sent an unexpected reply.") from None
        msg = choice.get("message") or {}
        if msg.get("refusal"):
            raise LabelError("The model declined to answer this scan.")
        text = msg.get("content")
        if isinstance(text, list):                       # content parts
            text = "".join(p.get("text", "") for p in text if isinstance(p, dict))
        if not text and choice.get("finish_reason") in ("content_filter", "safety"):
            raise LabelError("The model declined to answer this scan.")
        return parse_json(text or "")
    raise LabelError("The model service rejected the request.")


def _friendly(e: _Http) -> LabelError:
    if e.status == 429:
        h = e.headers
        wait = h.get("retry-after") or h.get("x-ratelimit-reset-tokens") or h.get("x-ratelimit-reset-requests")
        left = h.get("x-ratelimit-remaining-requests")
        extra = (f" The service asks for a wait of {wait}{'s' if str(wait).replace('.', '').isdigit() else ''}." if wait else "") \
            + (f" Requests left today: {left}." if left else "")
        return LabelError("The model is rate limited right now. Try again in a minute." + extra, 429)
    if e.status in (401, 403):
        return LabelError("The model service rejected the API key. Check LABEL_API_KEY.", 502)
    if e.status == 413:
        return LabelError("The request was too large for the model. Lower LABEL_MAX_IMAGES.", 502)
    if e.status == 400:
        return LabelError(f"The model service refused the request: {e.detail[:200]}", 502)
    if e.status == 404:
        return LabelError("The model was not found. Check LABEL_MODEL and LABEL_API_BASE.", 502)
    return LabelError(f"The model service failed ({e.status}).", 502)


# ---------------------------------------------------------------- fake provider

def fake(regs: list[dict], labels: list[dict], mapping: dict) -> dict:
    """Deterministic answers from geometry alone: the largest region is the main hall, a long thin one a corridor,
    the rest take the remaining labels in list order. Doors found in the walls become door places."""
    names = [l["name"] for l in labels]
    pick = lambda want: next((n for n in names if n.lower() == want.lower()), None)  # noqa: E731
    spare = [n for n in names if n.lower() not in ("main hall", "corridor", "entrance", "exit", "stairs", "lift")]
    out, k = [], 0
    for i, r in enumerate(sorted(regs, key=lambda r: -r["area"])):
        long_, short = r["size"]
        if i == 0 and pick("Main hall") and short >= 4:
            lab, conf, why = pick("Main hall"), 0.9, f"Largest region, {r['area']:.0f} m2"
        elif short and long_ / short >= 2.5 and pick("Corridor"):
            lab, conf, why = pick("Corridor"), 0.85, f"Long and narrow, {long_:.1f} by {short:.1f} m"
        elif spare:
            lab, conf, why = spare[k % len(spare)], 0.6, "Fake provider: next label in the list"
            k += 1
        else:
            lab, conf, why = "", 0.0, "No label fits"
        out.append({"id": r["id"], "label": lab, "suggested_label": "", "confidence": conf, "reason": why})
    places, mpp = [], mapping.get("mpp") or 0.05
    ox, oz = (mapping.get("origin") or [0, 0])[:2]
    seen = set()
    for r in regs:
        for x, z in r["doors"]:
            if (x, z) in seen:
                continue
            seen.add((x, z))
            places.append({"label": "Door", "category": "door", "confidence": 0.8,
                           "x_px": (x - ox) / mpp, "y_px": (z - oz) / mpp})
    return {"regions": out, "places": places}


def label(images: list[dict], regs: list[dict], region_table: str, labels: list[dict], mapping: dict) -> dict:
    if is_fake():
        return fake(regs, labels, mapping)
    return complete(build_messages(images, region_table, labels, mapping))


def num(v, default=0.0) -> float:
    try:
        f = float(v)
        return f if math.isfinite(f) else default
    except (TypeError, ValueError):
        return default
