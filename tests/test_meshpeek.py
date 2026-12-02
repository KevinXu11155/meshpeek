"""End-to-end tests for meshpeek: GLB optimization, 40MB+ stress test, and real MCP stdio protocol."""

from __future__ import annotations

import asyncio
import base64
import gzip
import io
import json
import struct
import sys
import time
from pathlib import Path

import pytest
from PIL import Image

from meshpeek.glb_opt import _pack_glb, _parse_glb_chunks, inspect_mesh_file, optimize_glb_for_preview
from meshpeek.store import MeshStore

import os

_ENV_MODELS_DIR = os.environ.get("MESHPEEK_TEST_MODELS_DIR", "")
REAL_MODELS_DIR = Path(_ENV_MODELS_DIR) if _ENV_MODELS_DIR else Path("__nonexistent__")
VENV_BIN = Path(sys.executable).parent


def _make_large_textured_glb(dst: Path, num_textures: int = 4, dim: int = 2048) -> int:
    """Build a valid multi-texture glTF 2.0 GLB with large uncompressed PNG textures."""
    # Single triangle geometry (36 bytes POS + 6 bytes indices)
    pos_bytes = struct.pack("<9f", 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0)
    idx_bytes = struct.pack("<3H", 0, 1, 2) + b"\x00\x00"  # 4-byte aligned

    bin_buf = bytearray()
    buffer_views = []

    # BV 0: positions
    buffer_views.append({"buffer": 0, "byteOffset": 0, "byteLength": len(pos_bytes), "target": 34962})
    bin_buf += pos_bytes

    # BV 1: indices
    buffer_views.append({"buffer": 0, "byteOffset": len(bin_buf), "byteLength": 6, "target": 34963})
    bin_buf += idx_bytes

    images = []
    textures = []
    # Create high-entropy 2K PNGs (~12 MB each) to stress-test genuine ~48 MB GLBs
    import os
    for t in range(num_textures):
        raw_pixels = os.urandom(dim * dim * 3)
        img = Image.frombytes("RGB", (dim, dim), raw_pixels)
        buf = io.BytesIO()
        img.save(buf, format="PNG", compress_level=1)
        png_bytes = buf.getvalue()

        pad = (4 - (len(bin_buf) % 4)) % 4
        bin_buf += b"\x00" * pad
        bv_idx = len(buffer_views)
        buffer_views.append({"buffer": 0, "byteOffset": len(bin_buf), "byteLength": len(png_bytes)})
        bin_buf += png_bytes

        images.append({"bufferView": bv_idx, "mimeType": "image/png", "name": f"tex_{t}"})
        textures.append({"source": t})

    gltf = {
        "asset": {"version": "2.0", "generator": "meshpeek-test"},
        "scene": 0,
        "scenes": [{"nodes": [0]}],
        "nodes": [{"mesh": 0}],
        "meshes": [
            {
                "primitives": [
                    {
                        "attributes": {"POSITION": 0},
                        "indices": 1,
                        "material": 0,
                    }
                ]
            }
        ],
        "materials": [
            {
                "name": "Mat0",
                "pbrMetallicRoughness": {"baseColorTexture": {"index": 0}},
                "normalTexture": {"index": 1} if num_textures > 1 else None,
            }
        ],
        "accessors": [
            {
                "bufferView": 0,
                "componentType": 5126,
                "count": 3,
                "type": "VEC3",
                "min": [0.0, 0.0, 0.0],
                "max": [1.0, 1.0, 0.0],
            },
            {
                "bufferView": 1,
                "componentType": 5123,
                "count": 3,
                "type": "SCALAR",
            },
        ],
        "textures": textures,
        "images": images,
        "bufferViews": buffer_views,
        "buffers": [{"byteLength": len(bin_buf)}],
    }
    if gltf["materials"][0]["normalTexture"] is None:
        del gltf["materials"][0]["normalTexture"]

    glb_bytes = _pack_glb(gltf, bytes(bin_buf))
    dst.write_bytes(glb_bytes)
    return len(glb_bytes)


def test_real_glb_preview_optimization(tmp_path: Path) -> None:
    cam = REAL_MODELS_DIR / "AntiqueCamera.glb"
    if not cam.is_file():
        pytest.skip("Real sample GLB not present")

    meta = inspect_mesh_file(cam)
    assert meta.format == "glb"
    assert meta.triangle_count == 20066
    assert meta.images_count == 6
    assert meta.max_texture_dim == 2048

    preview_out = tmp_path / "camera_preview.glb"
    res = optimize_glb_for_preview(cam, preview_out, max_tex_size=1024)
    assert res["optimized"] is True
    assert res["savings_pct"] >= 80.0
    assert preview_out.stat().st_size < 3 * 1024 * 1024

    # Verify preview GLB parses cleanly with exact same geometry counts
    prev_meta = inspect_mesh_file(preview_out)
    assert prev_meta.triangle_count == meta.triangle_count
    assert prev_meta.vertex_count == meta.vertex_count
    assert prev_meta.max_texture_dim <= 1024


def test_draco_glb_inspection_and_safety(tmp_path: Path) -> None:
    ferrari = REAL_MODELS_DIR / "ThreeJS_Ferrari.glb"
    if not ferrari.is_file():
        pytest.skip("Ferrari Draco GLB not present")

    meta = inspect_mesh_file(ferrari)
    assert meta.is_draco is True
    assert meta.triangle_count > 10000

    store = MeshStore(data_dir=tmp_path / "data", default_root=REAL_MODELS_DIR)
    prep = store.prepare_mesh(str(ferrari), quality="preview")
    # Reassemble all chunks and verify gzip -> valid GLB
    raw_gz = bytearray()
    for i in range(prep["num_chunks"]):
        ch = store.get_chunk(prep["blob_id"], i)
        raw_gz += base64.b64decode(ch["data_b64"])
    glb_bytes = gzip.decompress(bytes(raw_gz))
    gltf_json, _ = _parse_glb_chunks(glb_bytes)
    assert "KHR_draco_mesh_compression" in (gltf_json.get("extensionsUsed") or [])


def test_large_multi_10mb_stress_and_chunk_integrity(tmp_path: Path) -> None:
    big_glb = tmp_path / "stress_40mb.glb"
    orig_size = _make_large_textured_glb(big_glb, num_textures=4, dim=2048)
    assert orig_size > 15 * 1024 * 1024  # genuine multi-10MB GLB

    store = MeshStore(data_dir=tmp_path / "data", default_root=tmp_path)
    t0 = time.perf_counter()
    prep = store.prepare_mesh(str(big_glb), quality="preview")
    dt = time.perf_counter() - t0

    assert prep["effective_quality"] == "preview"
    assert prep["can_load_original"] is True
    # Even worst-case white-noise 2K textures shrink by > 65% in preview mode
    assert prep["compressed_bytes"] < orig_size * 0.35
    assert dt < 6.0

    # Verify second prepare hits disk cache near-instantly
    t1 = time.perf_counter()
    prep_cached = store.prepare_mesh(str(big_glb), quality="preview")
    dt_cached = time.perf_counter() - t1
    assert prep_cached["blob_id"] == prep["blob_id"]
    assert dt_cached < 0.5

    # Stream & gunzip original and verify bit-for-bit equality (with inline chunk 0)
    prep_orig = store.prepare_mesh(str(big_glb), quality="original")
    assert prep_orig["first_chunk_b64"]
    assert len(prep_orig["first_chunk_b64"]) < 850_000  # safely below 1 MiB MCP cap
    buf = bytearray(base64.b64decode(prep_orig["first_chunk_b64"]))
    for i in range(1, prep_orig["num_chunks"]):
        ch = store.get_chunk(prep_orig["blob_id"], i)
        assert len(ch["data_b64"]) < 850_000
        buf += base64.b64decode(ch["data_b64"])
    assert gzip.decompress(bytes(buf)) == big_glb.read_bytes()


def test_mcp_stdio_protocol_and_app_resources(tmp_path: Path) -> None:
    sample = tmp_path / "sample.glb"
    _make_large_textured_glb(sample, num_textures=1, dim=512)

    async def _run() -> None:
        from mcp import ClientSession, StdioServerParameters
        from mcp.client.stdio import stdio_client

        params = StdioServerParameters(
            command=sys.executable,
            args=["-m", "meshpeek.cli", "mcp", "--root", str(tmp_path), "--data-dir", str(tmp_path / "data")],
        )
        async with stdio_client(params) as (read, write):
            async with ClientSession(read, write) as session:
                await session.initialize()

                # 1. Verify UI resource
                resources = await session.list_resources()
                uris = [str(r.uri) for r in resources.resources]
                assert "ui://meshpeek/app.html" in uris
                ui_res = next(r for r in resources.resources if str(r.uri) == "ui://meshpeek/app.html")
                mime = getattr(ui_res, "mime_type", None) or getattr(ui_res, "mimeType", None)
                assert mime == "text/html;profile=mcp-app"

                read_res = await session.read_resource("ui://meshpeek/app.html")
                html_text = read_res.contents[0].text
                assert "<canvas id=\"stage-canvas\">" in html_text
                assert len(html_text.encode("utf-8")) < 10 * 1024 * 1024

                # 2. Verify tools & _meta visibility
                tools_resp = await session.list_tools()
                by_name = {t.name: t for t in tools_resp.tools}
                assert "peek_mesh" in by_name
                assert "open_meshpeek" in by_name
                assert "app_prepare_mesh" in by_name
                assert "app_get_chunk" in by_name

                peek_meta = by_name["peek_mesh"].meta or {}
                assert peek_meta["ui"]["resourceUri"] == "ui://meshpeek/app.html"
                assert peek_meta["com.google.antigravity/ui"]["entrypoints"][0]["type"] == "aux_pane"

                app_meta = by_name["app_get_chunk"].meta or {}
                assert app_meta["ui"]["visibility"] == ["app"]

                # 3. Call peek_mesh -> compact structured_content
                res_peek = await session.call_tool("peek_mesh", {"path": str(sample)})
                assert not (getattr(res_peek, "is_error", False) or getattr(res_peek, "isError", False))
                sc_peek = getattr(res_peek, "structured_content", None) or getattr(res_peek, "structuredContent", None)
                assert sc_peek["path"] == str(sample.resolve())

                # 4. Call app-only tools end-to-end
                res_prep = await session.call_tool("app_prepare_mesh", {"path": str(sample), "quality": "preview"})
                prep_data = (
                    getattr(res_prep, "structured_content", None)
                    or getattr(res_prep, "structuredContent", None)
                    or json.loads(res_prep.content[0].text)
                )
                assert prep_data["num_chunks"] >= 1

                gz_buf = bytearray()
                for idx in range(prep_data["num_chunks"]):
                    r_ch = await session.call_tool(
                        "app_get_chunk",
                        {"blob_id": prep_data["blob_id"], "chunk_index": idx},
                    )
                    ch_data = (
                        getattr(r_ch, "structured_content", None)
                        or getattr(r_ch, "structuredContent", None)
                        or json.loads(r_ch.content[0].text)
                    )
                    gz_buf += base64.b64decode(ch_data["data_b64"])
                decompressed = gzip.decompress(bytes(gz_buf))
                assert decompressed[:4] == b"glTF"

                # 5. Test snapshot capture round-trip
                tiny_png = io.BytesIO()
                Image.new("RGB", (16, 16), (40, 120, 220)).save(tiny_png, format="PNG")
                b64_png = "data:image/png;base64," + base64.b64encode(tiny_png.getvalue()).decode("ascii")
                r_snap = await session.call_tool(
                    "app_save_snapshot",
                    {"mesh_path": str(sample), "png_base64": b64_png, "camera_info": {"shading": "pbr"}},
                )
                snap_data = (
                    getattr(r_snap, "structured_content", None)
                    or getattr(r_snap, "structuredContent", None)
                    or json.loads(r_snap.content[0].text)
                )
                assert Path(snap_data["snapshot_path"]).is_file()

    asyncio.run(_run())
