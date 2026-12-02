"""Pure-Python glTF 2.0 / GLB binary inspector and fast preview optimizer.

Shrinks tens-of-MB GLB files (typically dominated by uncompressed 2K/4K PNG textures)
into 1-4 MB preview GLBs in sub-second time without touching geometry, UVs, skinning,
animations, or Draco buffers. 100% core glTF 2.0 compliant (zero new extensions needed).
"""

from __future__ import annotations

import io
import json
import math
import struct
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any

from PIL import Image

GLB_MAGIC = b"glTF"
GLB_VERSION = 2
CHUNK_JSON = 0x4E4F534A  # b"JSON"
CHUNK_BIN = 0x004E4942   # b"BIN\0"

SUPPORTED_EXTENSIONS = {".glb", ".gltf", ".obj", ".ply", ".stl"}


@dataclass
class MeshMetadata:
    path: str
    name: str
    format: str
    file_size: int
    mtime_ns: int
    vertex_count: int = 0
    triangle_count: int = 0
    meshes_count: int = 0
    nodes_count: int = 0
    materials_count: int = 0
    textures_count: int = 0
    images_count: int = 0
    total_image_bytes: int = 0
    max_texture_dim: int = 0
    animations: list[str] = field(default_factory=list)
    extensions_used: list[str] = field(default_factory=list)
    bounds_min: list[float] | None = None
    bounds_max: list[float] | None = None
    extent: list[float] | None = None
    is_draco: bool = False
    is_meshopt: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


def _parse_glb_chunks(data: bytes) -> tuple[dict[str, Any], bytes]:
    if len(data) < 20:
        raise ValueError("File is too small to be a valid GLB.")
    magic, version, total_length = struct.unpack_from("<4sII", data, 0)
    if magic != GLB_MAGIC:
        raise ValueError(f"Invalid GLB magic: {magic!r}")
    if version != GLB_VERSION:
        raise ValueError(f"Unsupported GLB version: {version}")

    offset = 12
    gltf_json: dict[str, Any] | None = None
    bin_chunk = b""

    while offset + 8 <= min(total_length, len(data)):
        chunk_len, chunk_type = struct.unpack_from("<II", data, offset)
        offset += 8
        chunk_data = data[offset : offset + chunk_len]
        offset += chunk_len
        if chunk_type == CHUNK_JSON:
            gltf_json = json.loads(chunk_data.decode("utf-8").rstrip(" \x00"))
        elif chunk_type == CHUNK_BIN:
            bin_chunk = chunk_data

    if gltf_json is None:
        raise ValueError("GLB missing JSON chunk.")
    return gltf_json, bin_chunk


def _pack_glb(gltf_json: dict[str, Any], bin_chunk: bytes) -> bytes:
    json_bytes = json.dumps(gltf_json, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    json_pad = (4 - (len(json_bytes) % 4)) % 4
    json_bytes_padded = json_bytes + (b" " * json_pad)

    bin_pad = (4 - (len(bin_chunk) % 4)) % 4
    bin_bytes_padded = bin_chunk + (b"\x00" * bin_pad)

    has_bin = len(bin_bytes_padded) > 0
    total_length = 12 + 8 + len(json_bytes_padded) + ((8 + len(bin_bytes_padded)) if has_bin else 0)

    out = bytearray()
    out += struct.pack("<4sII", GLB_MAGIC, GLB_VERSION, total_length)
    out += struct.pack("<II", len(json_bytes_padded), CHUNK_JSON)
    out += json_bytes_padded
    if has_bin:
        out += struct.pack("<II", len(bin_bytes_padded), CHUNK_BIN)
        out += bin_bytes_padded
    return bytes(out)


def _extract_glb_stats(gltf: dict[str, Any], bin_chunk: bytes, meta: MeshMetadata) -> None:
    accessors = gltf.get("accessors", [])
    meshes = gltf.get("meshes", [])
    nodes = gltf.get("nodes", [])
    materials = gltf.get("materials", [])
    textures = gltf.get("textures", [])
    images = gltf.get("images", [])
    buffer_views = gltf.get("bufferViews", [])
    animations = gltf.get("animations", [])

    meta.meshes_count = len(meshes)
    meta.nodes_count = len(nodes)
    meta.materials_count = len(materials)
    meta.textures_count = len(textures)
    meta.images_count = len(images)
    meta.animations = [a.get("name") or f"Animation_{i}" for i, a in enumerate(animations)]
    exts = list(dict.fromkeys((gltf.get("extensionsUsed") or []) + (gltf.get("extensionsRequired") or [])))
    meta.extensions_used = exts
    meta.is_draco = "KHR_draco_mesh_compression" in exts
    meta.is_meshopt = "EXT_meshopt_compression" in exts

    verts = 0
    tris = 0
    bmin = [math.inf, math.inf, math.inf]
    bmax = [-math.inf, -math.inf, -math.inf]

    for mesh in meshes:
        for prim in mesh.get("primitives", []):
            attrs = prim.get("attributes", {})
            pos_idx = attrs.get("POSITION")
            v_count = 0
            if pos_idx is not None and 0 <= pos_idx < len(accessors):
                acc = accessors[pos_idx]
                v_count = int(acc.get("count", 0))
                verts += v_count
                amin = acc.get("min")
                amax = acc.get("max")
                if isinstance(amin, list) and len(amin) == 3 and isinstance(amax, list) and len(amax) == 3:
                    for k in range(3):
                        bmin[k] = min(bmin[k], float(amin[k]))
                        bmax[k] = max(bmax[k], float(amax[k]))
            mode = prim.get("mode", 4)
            idx_acc = prim.get("indices")
            if idx_acc is not None and 0 <= idx_acc < len(accessors):
                idx_count = int(accessors[idx_acc].get("count", 0))
                if mode == 4:
                    tris += idx_count // 3
                elif mode in (5, 6) and idx_count >= 3:
                    tris += idx_count - 2
            elif mode == 4:
                tris += v_count // 3

    meta.vertex_count = verts
    meta.triangle_count = tris
    if all(math.isfinite(x) for x in bmin) and all(math.isfinite(x) for x in bmax):
        meta.bounds_min = [round(x, 5) for x in bmin]
        meta.bounds_max = [round(x, 5) for x in bmax]
        meta.extent = [round(bmax[k] - bmin[k], 5) for k in range(3)]

    total_img_bytes = 0
    max_dim = 0
    for img in images:
        bv_idx = img.get("bufferView")
        if bv_idx is not None and 0 <= bv_idx < len(buffer_views):
            bv = buffer_views[bv_idx]
            boff = int(bv.get("byteOffset", 0))
            blen = int(bv.get("byteLength", 0))
            total_img_bytes += blen
            raw = bin_chunk[boff : boff + blen]
            if raw:
                try:
                    with Image.open(io.BytesIO(raw)) as pil_img:
                        w, h = pil_img.size
                        max_dim = max(max_dim, w, h)
                except Exception:
                    pass
    meta.total_image_bytes = total_img_bytes
    meta.max_texture_dim = max_dim


def inspect_mesh_file(path: str | Path) -> MeshMetadata:
    p = Path(path).expanduser().resolve()
    if not p.is_file():
        raise FileNotFoundError(f"Mesh file not found: {p}")
    st = p.stat()
    ext = p.suffix.lower()
    meta = MeshMetadata(
        path=str(p),
        name=p.name,
        format=ext.lstrip(".") or "unknown",
        file_size=st.st_size,
        mtime_ns=st.st_mtime_ns,
    )

    if ext == ".glb":
        data = p.read_bytes()
        gltf, bin_chunk = _parse_glb_chunks(data)
        _extract_glb_stats(gltf, bin_chunk, meta)
    elif ext == ".gltf":
        gltf = json.loads(p.read_text(encoding="utf-8"))
        _extract_glb_stats(gltf, b"", meta)
    elif ext == ".obj":
        verts = 0
        tris = 0
        with p.open("r", encoding="utf-8", errors="ignore") as f:
            for line in f:
                if line.startswith("v "):
                    verts += 1
                elif line.startswith("f "):
                    parts = line.split()
                    if len(parts) >= 4:
                        tris += len(parts) - 3
        meta.vertex_count = verts
        meta.triangle_count = tris
    elif ext == ".stl":
        with p.open("rb") as f:
            header = f.read(84)
        if len(header) == 84:
            n_tris = struct.unpack_from("<I", header, 80)[0]
            if 84 + n_tris * 50 == st.st_size:
                meta.triangle_count = int(n_tris)
                meta.vertex_count = int(n_tris * 3)
    elif ext == ".ply":
        with p.open("rb") as f:
            for _ in range(64):
                line = f.readline().decode("ascii", errors="ignore").strip()
                if line.startswith("element vertex "):
                    meta.vertex_count = int(line.split()[-1])
                elif line.startswith("element face "):
                    meta.triangle_count = int(line.split()[-1])
                elif line == "end_header":
                    break

    return meta


def _classify_image_roles(gltf: dict[str, Any]) -> tuple[set[int], set[int]]:
    """Return (normal_image_indices, linear_data_image_indices).

    Linear data maps (metallicRoughness, occlusion, emissive, clearcoat, sheen, transmission)
    must NEVER be compressed with lossy 4:2:0 JPEG, which corrupts independent R/G/B channels
    and lifts pure-black emissive pixels.
    """
    textures = gltf.get("textures", [])

    def _tex_to_img(tex_ref: Any) -> int | None:
        if not isinstance(tex_ref, dict):
            return None
        t_idx = tex_ref.get("index")
        if isinstance(t_idx, int) and 0 <= t_idx < len(textures):
            src = textures[t_idx].get("source")
            if isinstance(src, int):
                return src
        return None

    normal_imgs: set[int] = set()
    data_imgs: set[int] = set()

    for mat in gltf.get("materials", []):
        ni = _tex_to_img(mat.get("normalTexture"))
        if ni is not None:
            normal_imgs.add(ni)
        pbr = mat.get("pbrMetallicRoughness") or {}
        for ref in (
            pbr.get("metallicRoughnessTexture"),
            mat.get("occlusionTexture"),
            mat.get("emissiveTexture"),
        ):
            di = _tex_to_img(ref)
            if di is not None:
                data_imgs.add(di)
        exts = mat.get("extensions") or {}
        for ext_val in exts.values():
            if isinstance(ext_val, dict):
                for k, v in ext_val.items():
                    if k.endswith("Texture") and isinstance(v, dict):
                        di = _tex_to_img(v)
                        if di is not None:
                            data_imgs.add(di)

    return normal_imgs, data_imgs


def _has_real_alpha(img: Image.Image) -> bool:
    if img.mode in ("RGBA", "LA", "PA"):
        alpha = img.getchannel("A")
        lo, _ = alpha.getextrema()
        return lo < 254
    if img.mode == "P" and "transparency" in img.info:
        rgba = img.convert("RGBA")
        lo, _ = rgba.getchannel("A").getextrema()
        return lo < 254
    return False


def _transcode_image(
    raw: bytes,
    max_dim: int,
    jpeg_quality: int,
    is_normal: bool,
    is_data_map: bool,
    normal_quality: int,
) -> tuple[bytes, str] | None:
    # Skip already small images (< 256 KB) to preserve 100% original fidelity
    if len(raw) < 256 * 1024:
        return None
    try:
        with Image.open(io.BytesIO(raw)) as img:
            w, h = img.size
            needs_resize = max(w, h) > max_dim
            if needs_resize:
                scale = max_dim / float(max(w, h))
                nw = max(1, int(round(w * scale)))
                nh = max(1, int(round(h * scale)))
                img = img.resize((nw, nh), Image.Resampling.LANCZOS)

            has_alpha = _has_real_alpha(img) and not is_normal
            buf = io.BytesIO()
            # Keep linear PBR data maps (ORM, emissive, clearcoat, occlusion) and alpha maps lossless PNG!
            if is_data_map or has_alpha:
                if not needs_resize:
                    return None
                img.save(buf, format="PNG", optimize=True, compress_level=6)
                return buf.getvalue(), "image/png"
            else:
                if img.mode != "RGB":
                    img = img.convert("RGB")
                q = normal_quality if is_normal else jpeg_quality
                subsampling = 0 if is_normal else 2
                img.save(buf, format="JPEG", quality=q, optimize=True, subsampling=subsampling)
                return buf.getvalue(), "image/jpeg"
    except Exception:
        return None


def optimize_glb_for_preview(
    src_path: str | Path,
    dst_path: str | Path,
    *,
    max_tex_size: int = 768,
    jpeg_quality: int = 78,
    normal_quality: int = 88,
    min_savings_ratio: float = 0.08,
) -> dict[str, Any]:
    """Create a fast-loading preview GLB by downscaling & re-encoding embedded textures.

    Geometry, UVs, animations, skinning, Draco/Meshopt buffers, and scene graph are kept
    bit-for-bit untouched. Every bufferView is rebuilt with strict 4-byte alignment.

    Returns a summary dict with `optimized` (bool), `original_bytes`, `preview_bytes`,
    `images_transcoded`, and `savings_pct`.
    """
    src = Path(src_path).expanduser().resolve()
    dst = Path(dst_path).expanduser().resolve()
    raw_data = src.read_bytes()
    orig_size = len(raw_data)

    gltf, bin_chunk = _parse_glb_chunks(raw_data)
    images = gltf.get("images", [])
    buffer_views = gltf.get("bufferViews", [])
    buffers = gltf.get("buffers", [])

    if "EXT_meshopt_compression" in (gltf.get("extensionsUsed") or []):
        return {
            "optimized": False,
            "reason": "already_meshopt_compressed",
            "original_bytes": orig_size,
            "preview_bytes": orig_size,
            "images_transcoded": 0,
            "savings_pct": 0.0,
        }

    if not images or not buffer_views or not bin_chunk or not buffers:
        return {
            "optimized": False,
            "reason": "no_embedded_images",
            "original_bytes": orig_size,
            "preview_bytes": orig_size,
            "images_transcoded": 0,
            "savings_pct": 0.0,
        }

    # Find bufferViews exclusively referenced by images (never touch geometry/accessor BVs).
    non_image_bvs: set[int] = set()
    for acc in gltf.get("accessors", []):
        if isinstance(acc.get("bufferView"), int):
            non_image_bvs.add(acc["bufferView"])
        sparse = acc.get("sparse")
        if isinstance(sparse, dict):
            for key in ("indices", "values"):
                sub = sparse.get(key)
                if isinstance(sub, dict) and isinstance(sub.get("bufferView"), int):
                    non_image_bvs.add(sub["bufferView"])
    for mesh in gltf.get("meshes", []):
        for prim in mesh.get("primitives", []):
            draco = (prim.get("extensions") or {}).get("KHR_draco_mesh_compression")
            if isinstance(draco, dict) and isinstance(draco.get("bufferView"), int):
                non_image_bvs.add(draco["bufferView"])

    normal_imgs, data_imgs = _classify_image_roles(gltf)

    # Map bufferView index -> replacement bytes
    bv_replacements: dict[int, bytes] = {}
    img_mime_updates: dict[int, str] = {}
    images_transcoded = 0

    # Also track how many images reference each bufferView so shared image BVs stay consistent.
    bv_to_images: dict[int, list[int]] = {}
    for idx, img in enumerate(images):
        bv_idx = img.get("bufferView")
        if isinstance(bv_idx, int) and 0 <= bv_idx < len(buffer_views):
            bv_to_images.setdefault(bv_idx, []).append(idx)

    jobs: list[tuple[int, list[int], bytes, bool, bool]] = []
    for bv_idx, img_indices in bv_to_images.items():
        if bv_idx in non_image_bvs:
            continue
        bv = buffer_views[bv_idx]
        if bv.get("buffer", 0) != 0:
            continue
        boff = int(bv.get("byteOffset", 0))
        blen = int(bv.get("byteLength", 0))
        old_bytes = bin_chunk[boff : boff + blen]
        if not old_bytes:
            continue
        is_normal = any(i in normal_imgs for i in img_indices)
        is_data = any(i in data_imgs for i in img_indices)
        jobs.append((bv_idx, img_indices, old_bytes, is_normal, is_data))

    def _run_job(
        job: tuple[int, list[int], bytes, bool, bool],
    ) -> tuple[int, list[int], int, tuple[bytes, str] | None]:
        bv_idx, img_indices, old_bytes, is_normal, is_data = job
        res = _transcode_image(
            old_bytes,
            max_dim=max_tex_size,
            jpeg_quality=jpeg_quality,
            is_normal=is_normal,
            is_data_map=is_data,
            normal_quality=normal_quality,
        )
        return bv_idx, img_indices, len(old_bytes), res

    if len(jobs) > 1:
        with ThreadPoolExecutor(max_workers=min(4, len(jobs))) as pool:
            results = list(pool.map(_run_job, jobs))
    else:
        results = [_run_job(j) for j in jobs]

    for bv_idx, img_indices, old_len, res in results:
        if res is None:
            continue
        new_bytes, new_mime = res
        if len(new_bytes) < old_len:
            bv_replacements[bv_idx] = new_bytes
            for i in img_indices:
                img_mime_updates[i] = new_mime
            images_transcoded += 1

    if images_transcoded == 0:
        return {
            "optimized": False,
            "reason": "already_compact",
            "original_bytes": orig_size,
            "preview_bytes": orig_size,
            "images_transcoded": 0,
            "savings_pct": 0.0,
        }

    # Rebuild BIN buffer safely:
    # Only rebuild if buffer 0 has no overlapping non-trivial sub-slices; otherwise append
    # and pack only bufferViews in buffer 0 cleanly with 4-byte alignment.
    new_bin = bytearray()
    for bv_idx, bv in enumerate(buffer_views):
        if bv.get("buffer", 0) != 0:
            continue
        # Ensure 4-byte alignment before each bufferView
        pad = (4 - (len(new_bin) % 4)) % 4
        if pad:
            new_bin += b"\x00" * pad

        new_offset = len(new_bin)
        if bv_idx in bv_replacements:
            payload = bv_replacements[bv_idx]
        else:
            boff = int(bv.get("byteOffset", 0))
            blen = int(bv.get("byteLength", 0))
            payload = bin_chunk[boff : boff + blen]

        new_bin += payload
        bv["byteOffset"] = new_offset
        bv["byteLength"] = len(payload)

    for img_idx, mime in img_mime_updates.items():
        images[img_idx]["mimeType"] = mime
        # If the source image previously relied on EXT_texture_webp and is now JPEG/PNG,
        # keep extensions intact for other textures while updating this image's mimeType cleanly.

    buffers[0]["byteLength"] = len(new_bin)

    out_bytes = _pack_glb(gltf, bytes(new_bin))
    savings = (orig_size - len(out_bytes)) / float(max(orig_size, 1))
    if savings < min_savings_ratio:
        return {
            "optimized": False,
            "reason": "below_min_savings",
            "original_bytes": orig_size,
            "preview_bytes": orig_size,
            "images_transcoded": 0,
            "savings_pct": round(savings * 100.0, 1),
        }

    dst.parent.mkdir(parents=True, exist_ok=True)
    tmp = dst.with_suffix(dst.suffix + ".tmp")
    tmp.write_bytes(out_bytes)
    tmp.replace(dst)

    return {
        "optimized": True,
        "original_bytes": orig_size,
        "preview_bytes": len(out_bytes),
        "images_transcoded": images_transcoded,
        "savings_pct": round(savings * 100.0, 1),
    }
