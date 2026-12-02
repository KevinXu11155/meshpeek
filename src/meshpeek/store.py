"""Disk-backed cache, directory scanner, gzip chunk streamer, and snapshot manager."""

from __future__ import annotations

import base64
import gzip
import hashlib
import math
import os
import shutil
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from meshpeek.glb_opt import (
    SUPPORTED_EXTENSIONS,
    inspect_mesh_file,
    optimize_glb_for_preview,
)

# 576 KiB raw chunk -> ~768 KiB base64 JSON payload (fewer MCP round-trips, safely under 1 MiB)
DEFAULT_CHUNK_SIZE = 576 * 1024
SKIP_DIRS = {
    ".git",
    ".hg",
    ".svn",
    ".venv",
    "venv",
    "node_modules",
    "__pycache__",
    ".pytest_cache",
    ".mypy_cache",
    ".toolchain",
    "dist",
    "build",
}


@dataclass
class BlobEntry:
    blob_id: str
    gz_path: Path
    source_path: Path
    raw_bytes: int
    compressed_bytes: int
    chunk_size: int
    num_chunks: int


class MeshStore:
    """Manages cached preview GLBs, gzipped wire blobs, directory browsing, and snapshots."""

    def __init__(
        self,
        data_dir: str | Path | None = None,
        default_root: str | Path | None = None,
        chunk_size: int = DEFAULT_CHUNK_SIZE,
    ) -> None:
        base_data = Path(
            data_dir
            or os.environ.get("MESHPEEK_DATA_DIR")
            or (Path.home() / ".cache" / "meshpeek")
        ).expanduser().resolve()
        self.data_dir = base_data
        self.cache_dir = self.data_dir / "cache"
        self.snapshot_dir = self.data_dir / "snapshots"
        self.cache_dir.mkdir(parents=True, exist_ok=True)
        self.snapshot_dir.mkdir(parents=True, exist_ok=True)

        self.default_root = Path(
            default_root or os.environ.get("MESHPEEK_ROOT") or Path.cwd()
        ).expanduser().resolve()
        self.chunk_size = int(chunk_size)
        self._blobs: dict[str, BlobEntry] = {}

    def resolve_path(self, path: str | Path) -> Path:
        p = Path(path).expanduser()
        if not p.is_absolute():
            p = self.default_root / p
        return p.resolve()

    def stat_file(self, path: str) -> dict[str, Any]:
        p = self.resolve_path(path)
        if not p.is_file():
            return {"exists": False, "path": str(p), "file_size": 0, "mtime_ns": 0}
        st = p.stat()
        return {
            "exists": True,
            "path": str(p),
            "name": p.name,
            "file_size": st.st_size,
            "mtime_ns": st.st_mtime_ns,
        }

    def list_meshes(
        self,
        dir_path: str | None = None,
        *,
        recursive: bool = True,
        limit: int = 200,
    ) -> dict[str, Any]:
        root = self.resolve_path(dir_path) if dir_path else self.default_root
        if root.is_file():
            root = root.parent
        if not root.is_dir():
            raise FileNotFoundError(f"Directory not found: {root}")

        items: list[dict[str, Any]] = []
        truncated = False

        if recursive:
            for cur_root, dirs, files in os.walk(root):
                dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
                for fname in sorted(files):
                    ext = os.path.splitext(fname)[1].lower()
                    if ext not in SUPPORTED_EXTENSIONS:
                        continue
                    fpath = Path(cur_root) / fname
                    try:
                        st = fpath.stat()
                    except OSError:
                        continue
                    rel = os.path.relpath(fpath, root)
                    items.append(
                        {
                            "path": str(fpath),
                            "rel_path": rel,
                            "name": fname,
                            "format": ext.lstrip("."),
                            "file_size": st.st_size,
                            "mtime_ns": st.st_mtime_ns,
                        }
                    )
                    if len(items) >= limit:
                        truncated = True
                        break
                if truncated:
                    break
        else:
            for entry in sorted(root.iterdir(), key=lambda x: x.name.lower()):
                if not entry.is_file():
                    continue
                ext = entry.suffix.lower()
                if ext not in SUPPORTED_EXTENSIONS:
                    continue
                try:
                    st = entry.stat()
                except OSError:
                    continue
                items.append(
                    {
                        "path": str(entry),
                        "rel_path": entry.name,
                        "name": entry.name,
                        "format": ext.lstrip("."),
                        "file_size": st.st_size,
                        "mtime_ns": st.st_mtime_ns,
                    }
                )
                if len(items) >= limit:
                    truncated = True
                    break

        # Sort most recently modified first so freshly generated meshes sit at the top
        items.sort(key=lambda x: x["mtime_ns"], reverse=True)
        return {
            "root": str(root),
            "parent": str(root.parent) if root.parent != root else str(root),
            "count": len(items),
            "truncated": truncated,
            "items": items,
        }

    def _cache_key(self, p: Path, st_mtime_ns: int, st_size: int, quality: str) -> str:
        raw = f"v1|{p}|{st_mtime_ns}|{st_size}|{quality}".encode("utf-8")
        return hashlib.sha256(raw).hexdigest()[:20]

    def _ensure_gzip(self, src_file: Path, gz_file: Path) -> int:
        if gz_file.is_file() and gz_file.stat().st_size > 0:
            return gz_file.stat().st_size
        tmp = gz_file.with_suffix(".gz.tmp")
        # compresslevel=1 is ~4-5x faster on multi-10MB GLBs with nearly identical wire size
        with src_file.open("rb") as f_in, gzip.open(tmp, "wb", compresslevel=1) as f_out:
            shutil.copyfileobj(f_in, f_out, length=512 * 1024)
        tmp.replace(gz_file)
        return gz_file.stat().st_size

    def prepare_mesh(
        self,
        path: str,
        *,
        quality: str = "preview",
        max_tex_size: int = 768,
        inline_first_chunk: bool = True,
    ) -> dict[str, Any]:
        """Inspect, optionally build a cached fast-preview GLB, gzip-pack, and register chunks."""
        p = self.resolve_path(path)
        if not p.is_file():
            raise FileNotFoundError(f"Mesh file not found: {p}")

        meta = inspect_mesh_file(p)
        req_quality = "original" if quality == "original" else "preview"
        effective_quality = req_quality
        opt_summary: dict[str, Any] = {
            "optimized": False,
            "reason": "original_requested" if req_quality == "original" else "not_glb",
            "original_bytes": meta.file_size,
            "preview_bytes": meta.file_size,
            "images_transcoded": 0,
            "savings_pct": 0.0,
        }

        target_file = p
        if req_quality == "preview" and meta.format == "glb" and meta.file_size >= 128 * 1024:
            prev_key = self._cache_key(p, meta.mtime_ns, meta.file_size, f"preview_{max_tex_size}")
            preview_path = self.cache_dir / f"{prev_key}.preview.glb"
            if preview_path.is_file() and preview_path.stat().st_size > 0:
                prev_size = preview_path.stat().st_size
                target_file = preview_path
                opt_summary = {
                    "optimized": True,
                    "cached": True,
                    "original_bytes": meta.file_size,
                    "preview_bytes": prev_size,
                    "images_transcoded": meta.images_count,
                    "savings_pct": round((meta.file_size - prev_size) / max(meta.file_size, 1) * 100.0, 1),
                }
            else:
                opt_summary = optimize_glb_for_preview(
                    p,
                    preview_path,
                    max_tex_size=max_tex_size,
                )
                if opt_summary.get("optimized"):
                    target_file = preview_path
                else:
                    effective_quality = "original"
        elif req_quality == "preview":
            effective_quality = "original"

        blob_id = self._cache_key(
            p,
            meta.mtime_ns,
            meta.file_size,
            f"{effective_quality}_{max_tex_size}" if effective_quality == "preview" else "original",
        )
        gz_path = self.cache_dir / f"{blob_id}.glb.gz"
        compressed_bytes = self._ensure_gzip(target_file, gz_path)
        raw_bytes = target_file.stat().st_size
        num_chunks = max(1, math.ceil(compressed_bytes / float(self.chunk_size)))

        entry = BlobEntry(
            blob_id=blob_id,
            gz_path=gz_path,
            source_path=p,
            raw_bytes=raw_bytes,
            compressed_bytes=compressed_bytes,
            chunk_size=self.chunk_size,
            num_chunks=num_chunks,
        )
        self._blobs[blob_id] = entry

        # Inline chunk 0 right inside prepare_mesh to eliminate an entire MCP RTT
        # (and deliver small/medium meshes in 1 single RPC call!)
        first_chunk_b64 = ""
        first_chunk_bytes = 0
        if inline_first_chunk and compressed_bytes > 0:
            with gz_path.open("rb") as f_gz:
                c0 = f_gz.read(self.chunk_size)
            first_chunk_bytes = len(c0)
            first_chunk_b64 = base64.b64encode(c0).decode("ascii")

        return {
            "blob_id": blob_id,
            "path": str(p),
            "name": p.name,
            "format": meta.format,
            "requested_quality": req_quality,
            "effective_quality": effective_quality,
            "can_load_original": effective_quality == "preview",
            "original_bytes": meta.file_size,
            "raw_bytes": raw_bytes,
            "compressed_bytes": compressed_bytes,
            "compression": "gzip",
            "chunk_size": self.chunk_size,
            "num_chunks": num_chunks,
            "first_chunk_b64": first_chunk_b64,
            "first_chunk_bytes": first_chunk_bytes,
            "optimization": opt_summary,
            "metadata": meta.to_dict(),
        }

    def get_chunk(self, blob_id: str, chunk_index: int) -> dict[str, Any]:
        entry = self._blobs.get(blob_id)
        if entry is None:
            # Recover from disk cache across stateless calls if blob_id exists
            gz_path = self.cache_dir / f"{blob_id}.glb.gz"
            if not gz_path.is_file():
                raise KeyError(f"Unknown or expired blob_id: {blob_id}")
            comp_size = gz_path.stat().st_size
            num_chunks = max(1, math.ceil(comp_size / float(self.chunk_size)))
            entry = BlobEntry(
                blob_id=blob_id,
                gz_path=gz_path,
                source_path=gz_path,
                raw_bytes=comp_size,
                compressed_bytes=comp_size,
                chunk_size=self.chunk_size,
                num_chunks=num_chunks,
            )
            self._blobs[blob_id] = entry

        if chunk_index < 0 or chunk_index >= entry.num_chunks:
            raise IndexError(f"chunk_index {chunk_index} out of range [0, {entry.num_chunks})")

        offset = chunk_index * entry.chunk_size
        with entry.gz_path.open("rb") as f:
            f.seek(offset)
            chunk_bytes = f.read(entry.chunk_size)

        return {
            "blob_id": blob_id,
            "chunk_index": chunk_index,
            "num_chunks": entry.num_chunks,
            "byte_length": len(chunk_bytes),
            "data_b64": base64.b64encode(chunk_bytes).decode("ascii"),
        }

    def save_snapshot(
        self,
        mesh_path: str,
        png_base64: str,
        camera_info: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        payload = png_base64
        if "," in payload and payload.startswith("data:"):
            payload = payload.split(",", 1)[1]
        png_bytes = base64.b64decode(payload)
        stem = Path(mesh_path).stem if mesh_path else "mesh"
        safe_stem = "".join(c if c.isalnum() or c in "-_" else "_" for c in stem)[:40] or "mesh"
        ts = time.strftime("%Y%m%d_%H%M%S")
        short = hashlib.sha1(png_bytes[:2048]).hexdigest()[:6]
        fname = f"{safe_stem}_{ts}_{short}.png"
        out_path = self.snapshot_dir / fname
        out_path.write_bytes(png_bytes)
        return {
            "snapshot_path": str(out_path),
            "filename": fname,
            "size_bytes": len(png_bytes),
            "mesh_path": str(mesh_path),
            "camera_info": camera_info or {},
            "resource_uri": f"meshpeek://snapshot/{fname}",
        }
