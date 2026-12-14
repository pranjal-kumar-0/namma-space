"""Make model.lite.glb from model.glb: weld, simplify to about half, meshopt, textures capped at 2048 px as WebP.
Also model.tiny.glb for the map page: about 4 percent of the triangles, 256 px WebP textures, meshopt.

    python -m roomkit.compress outputs/<id>
"""
import logging
import shutil
import subprocess
import sys
from pathlib import Path

log = logging.getLogger("roomkit.compress")

GLTF_TRANSFORM = "@gltf-transform/cli@4.5.1"
TIMEOUT = 600
TINY_RATIO = 0.04
TINY_ERROR = 0.02


def compress_model(scan_dir: Path) -> Path | None:
    """Write <scan_dir>/model.lite.glb, then model.tiny.glb (best effort). Returns the lite path, or None when
    it could not be made (never raises)."""
    out = _lite(scan_dir)
    if out:
        tiny_model(scan_dir)
    return out


def tiny_model(scan_dir: Path) -> Path | None:
    """Write <scan_dir>/model.tiny.glb for the map: simplified to about 4 percent, 256 px WebP, meshopt.
    Returns its path, or None when it could not be made (never raises)."""
    scan_dir = Path(scan_dir)
    src, dst = scan_dir / "model.glb", scan_dir / "model.tiny.glb"
    try:
        if not src.exists():
            raise FileNotFoundError(f"{src} not found")
        npx = shutil.which("npx")
        if not npx:
            raise RuntimeError("npx is not installed (Node is needed for the tiny model)")
        tmp = scan_dir / "model.tiny.tmp.glb"
        r = subprocess.run(
            [npx, "--yes", GLTF_TRANSFORM, "optimize", str(src), str(tmp),
             "--simplify-ratio", str(TINY_RATIO), "--simplify-error", str(TINY_ERROR), "--compress", "meshopt",
             "--texture-compress", "webp", "--texture-size", "256"],
            capture_output=True, text=True, timeout=TIMEOUT)
        if r.returncode != 0 or not tmp.exists():
            tmp.unlink(missing_ok=True)
            raise RuntimeError((r.stderr or r.stdout).strip()[-500:] or f"exit code {r.returncode}")
        tmp.replace(dst)
        log.info("tiny model %s: %.0f KB", scan_dir.name, dst.stat().st_size / 1e3)
        return dst
    except Exception as e:
        log.error("could not make the tiny model for %s: %s", scan_dir, e)
        return None


def _lite(scan_dir: Path) -> Path | None:
    scan_dir = Path(scan_dir)
    src, dst = scan_dir / "model.glb", scan_dir / "model.lite.glb"
    try:
        if not src.exists():
            raise FileNotFoundError(f"{src} not found")
        npx = shutil.which("npx")
        if not npx:
            raise RuntimeError("npx is not installed (Node is needed for the lite model)")
        tmp = scan_dir / "model.lite.tmp.glb"
        r = subprocess.run(
            [npx, "--yes", GLTF_TRANSFORM, "optimize", str(src), str(tmp),
             "--simplify-ratio", "0.5", "--simplify-error", "0.001", "--compress", "meshopt",
             "--texture-compress", "webp", "--texture-size", "2048"],
            capture_output=True, text=True, timeout=TIMEOUT)
        if r.returncode != 0 or not tmp.exists():
            tmp.unlink(missing_ok=True)
            raise RuntimeError((r.stderr or r.stdout).strip()[-500:] or f"exit code {r.returncode}")
        tmp.replace(dst)
        log.info("lite model %s: %.1f MB -> %.1f MB", scan_dir.name, src.stat().st_size / 1e6, dst.stat().st_size / 1e6)
        return dst
    except Exception as e:  # compression is optional: the import must still succeed
        log.error("could not make the lite model for %s: %s", scan_dir, e)
        return None


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    if len(sys.argv) != 2:
        sys.exit("usage: python -m roomkit.compress outputs/<id>")
    out = compress_model(Path(sys.argv[1]))
    if not out:
        sys.exit(1)
    d = Path(sys.argv[1])
    print(f"model.glb {(d / 'model.glb').stat().st_size / 1e6:.1f} MB -> model.lite.glb {out.stat().st_size / 1e6:.1f} MB")
    if (d / "model.tiny.glb").exists():
        print(f"model.tiny.glb {(d / 'model.tiny.glb').stat().st_size / 1e3:.0f} KB")
