"""POST /api/transcribe on a short spoken clip ("take me to the dustbin", synthesised), then the page's own
parseVoice on the transcript must give the query "dustbin". Downloads whisper-tiny.en into models/ on first run.

Run:  .venv/bin/python tests/test_transcribe.py"""

import json
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
from fastapi.testclient import TestClient  # noqa: E402

import server  # noqa: E402

CLIP = ROOT / "tests" / "data" / "voice_dustbin.ogg"


def parse_voice(text):
    """web/voice.js parseVoice, run in node (copied to .mjs so node treats it as a module)."""
    with tempfile.TemporaryDirectory() as d:
        shutil.copy(ROOT / "web" / "voice.js", Path(d) / "voice.mjs")
        js = f"import('{Path(d) / 'voice.mjs'}').then(m => console.log(JSON.stringify(m.parseVoice({json.dumps(text)}))))"
        return json.loads(subprocess.run(["node", "-e", js], capture_output=True, text=True, check=True).stdout)


def main():
    c = TestClient(server.app)       # no `with`: the scan worker threads are not needed here
    audio = CLIP.read_bytes()

    t = time.time()
    r = c.post("/api/transcribe", content=audio, headers={"content-type": "audio/ogg;codecs=opus"})
    first = time.time() - t
    assert r.status_code == 200, r.text
    text = r.json()["text"]
    t = time.time()
    r = c.post("/api/transcribe", content=audio, headers={"content-type": "audio/ogg"})
    warm = time.time() - t
    assert r.json()["text"] == text
    assert "dustbin" in text.lower(), text

    if shutil.which("node"):
        p = parse_voice(text)
        assert p == {"query": "dustbin", "intent": "go"}, p
    else:
        print("(node not found: parseVoice not checked)")

    assert c.post("/api/transcribe", content=audio, headers={"content-type": "text/plain"}).status_code == 415
    assert c.post("/api/transcribe", content=b"x" * (server.MAX_AUDIO + 1),
                  headers={"content-type": "audio/wav"}).status_code == 413
    assert c.post("/api/transcribe", content=b"not audio at all", headers={"content-type": "audio/webm"}).status_code == 400
    silence = subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono", "-t", "2",
                              "-c:a", "libopus", "-f", "webm", "pipe:1"], capture_output=True, check=True).stdout
    assert c.post("/api/transcribe", content=silence, headers={"content-type": "audio/webm"}).json()["text"] == ""
    print(f"ok  {text!r} -> dustbin; first request {first:.1f}s (model load), then {warm:.2f}s")


if __name__ == "__main__":
    main()
