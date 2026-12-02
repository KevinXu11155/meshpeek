"""MCP App (SEP-1865) server for meshpeek.

Exposes:
- `ui://meshpeek/app.html` (`text/html;profile=mcp-app`)
- Model + App tools (`peek_mesh`, `open_meshpeek`) with Antigravity aux_pane + global entrypoints
- App-only streaming & file tools (`visibility: ["app"]`, zero LLM context overhead!)
"""

from __future__ import annotations

import os
from pathlib import Path
from typing import Any

from mcp import types as mcp_types

try:
    from mcp.server.mcpserver import MCPServer
except ImportError:  # mcp < 2.0 compatibility
    from mcp.server.fastmcp import FastMCP as MCPServer  # type: ignore

from meshpeek.glb_opt import inspect_mesh_file
from meshpeek.store import MeshStore

APP_URI = "ui://meshpeek/app.html"

PEEK_META: dict[str, Any] = {
    "ui": {"resourceUri": APP_URI},
    "com.google.antigravity/ui": {
        "entrypoints": [
            {"type": "aux_pane", "title": "MeshPeek 3D"},
        ]
    },
}

BROWSER_META: dict[str, Any] = {
    "ui": {"resourceUri": APP_URI},
    "com.google.antigravity/ui": {
        "entrypoints": [
            {"type": "aux_pane", "title": "MeshPeek 3D"},
            {"type": "global", "title": "MeshPeek"},
        ]
    },
}

APP_ONLY_META: dict[str, Any] = {
    "ui": {"visibility": ["app"]},
}


def _human_bytes(n: int) -> str:
    val = float(n)
    for unit in ("B", "KB", "MB", "GB"):
        if val < 1024.0 or unit == "GB":
            return f"{val:.1f} {unit}" if unit != "B" else f"{int(val)} B"
        val /= 1024.0
    return f"{n} B"


def load_app_html() -> str:
    override = os.environ.get("MESHPEEK_APP_HTML")
    if override:
        p = Path(override).expanduser().resolve()
        if p.is_file():
            return p.read_text(encoding="utf-8")
    static_html = Path(__file__).parent / "static" / "app.html"
    if static_html.is_file():
        return static_html.read_text(encoding="utf-8")
    return (
        "<!doctype html><html><body style='font-family:sans-serif;padding:20px'>"
        "<h3>MeshPeek UI bundle missing</h3>"
        "<p>Run <code>npm run build</code> inside <code>web/</code> to generate "
        "<code>src/meshpeek/static/app.html</code>.</p></body></html>"
    )


def create_mcp_server(
    *,
    data_dir: str | Path | None = None,
    default_root: str | Path | None = None,
) -> MCPServer:
    store = MeshStore(data_dir=data_dir, default_root=default_root)
    mcp = MCPServer("meshpeek")

    @mcp.resource(
        APP_URI,
        name="MeshPeek 3D Viewer",
        description="Interactive Three.js PBR 3D mesh viewer with progressive chunked loading.",
        mime_type="text/html;profile=mcp-app",
        meta={"ui": {"prefersBorder": False}},
    )
    def app_html_resource() -> str:
        return load_app_html()

    @mcp.resource(
        "meshpeek://snapshot/{filename}",
        name="MeshPeek Viewport Snapshot",
        description="High-resolution PBR PNG snapshot captured from the user's browser viewport.",
        mime_type="image/png",
    )
    def snapshot_resource(filename: str) -> bytes:
        safe = Path(filename).name
        target = store.snapshot_dir / safe
        if not target.is_file():
            raise FileNotFoundError(f"Snapshot not found: {safe}")
        return target.read_bytes()

    @mcp.tool(
        name="peek_mesh",
        title="Inspect 3D Mesh (MeshPeek)",
        description=(
            "Open an interactive 3D PBR viewer for a .glb, .gltf, .obj, .ply, or .stl file "
            "right in the user's browser/side pane (zero server GPU/rendering needed). "
            "Optionally pass compare_path for synchronized side-by-side comparison. "
            "Large multi-10MB GLB files load in ~1s via cached texture preview with a 1-click "
            "toggle to stream the lossless original."
        ),
        meta=PEEK_META,
    )
    def peek_mesh(
        path: str = "",
        compare_path: str = "",
        quality: str = "preview",
        title: str = "",
    ) -> mcp_types.CallToolResult:
        if not path:
            listing = store.list_meshes(None, recursive=True, limit=120)
            summary = (
                f"Opened MeshPeek browser in {listing['root']} "
                f"({listing['count']} 3D mesh files found)."
            )
            return mcp_types.CallToolResult(
                content=[mcp_types.TextContent(type="text", text=summary)],
                structured_content={
                    "mode": "browser",
                    "root": listing["root"],
                    "listing": listing,
                },
            )

        resolved = store.resolve_path(path)
        if resolved.is_dir():
            listing = store.list_meshes(str(resolved), recursive=True, limit=120)
            summary = (
                f"Opened MeshPeek folder gallery for {resolved} "
                f"({listing['count']} 3D mesh files found)."
            )
            return mcp_types.CallToolResult(
                content=[mcp_types.TextContent(type="text", text=summary)],
                structured_content={
                    "mode": "browser",
                    "root": str(resolved),
                    "listing": listing,
                },
            )

        meta = inspect_mesh_file(resolved)
        compare_meta = None
        if compare_path:
            c_resolved = store.resolve_path(compare_path)
            if c_resolved.is_file():
                compare_meta = inspect_mesh_file(c_resolved).to_dict()

        lines = [
            f"Opened **{meta.name}** in MeshPeek 3D viewer (`{meta.path}`).",
            (
                f"- Size: {_human_bytes(meta.file_size)} | "
                f"Triangles: {meta.triangle_count:,} | Vertices: {meta.vertex_count:,}"
            ),
        ]
        if meta.images_count:
            lines.append(
                f"- Textures: {meta.images_count} embedded "
                f"({_human_bytes(meta.total_image_bytes)}, max {meta.max_texture_dim}px)"
            )
        if meta.extent:
            lines.append(
                f"- Bounds extent: {meta.extent[0]:.3f} × {meta.extent[1]:.3f} × {meta.extent[2]:.3f}"
            )
        if meta.animations:
            lines.append(f"- Animations: {', '.join(meta.animations[:6])}")
        if compare_meta:
            lines.append(f"- Side-by-side compare: **{compare_meta['name']}**")

        structured = {
            "mode": "compare" if compare_meta else "single",
            "path": meta.path,
            "compare_path": compare_meta["path"] if compare_meta else "",
            "quality": "original" if quality == "original" else "preview",
            "title": title or meta.name,
            "root": str(resolved.parent),
            "metadata": meta.to_dict(),
            "compare_metadata": compare_meta,
        }
        return mcp_types.CallToolResult(
            content=[mcp_types.TextContent(type="text", text="\n".join(lines))],
            structured_content=structured,
        )

    @mcp.tool(
        name="open_meshpeek",
        title="MeshPeek 3D Browser",
        description=(
            "Open the interactive MeshPeek 3D file browser and viewer for a directory of "
            ".glb/.gltf/.obj/.ply/.stl files on the remote machine."
        ),
        meta=BROWSER_META,
    )
    def open_meshpeek(root_dir: str = "") -> mcp_types.CallToolResult:
        listing = store.list_meshes(root_dir or None, recursive=True, limit=150)
        summary = (
            f"Opened MeshPeek 3D Browser at `{listing['root']}` "
            f"({listing['count']} 3D files)."
        )
        return mcp_types.CallToolResult(
            content=[mcp_types.TextContent(type="text", text=summary)],
            structured_content={
                "mode": "browser",
                "root": listing["root"],
                "listing": listing,
            },
        )

    # ------------------------------------------------------------------
    # App-only tools (visibility: ["app"]) — invisible to the LLM!
    # ------------------------------------------------------------------

    @mcp.tool(name="app_list_meshes", meta=APP_ONLY_META)
    def app_list_meshes(
        dir_path: str = "",
        recursive: bool = True,
        limit: int = 200,
    ) -> dict[str, Any]:
        return store.list_meshes(dir_path or None, recursive=recursive, limit=limit)

    @mcp.tool(name="app_prepare_mesh", meta=APP_ONLY_META)
    def app_prepare_mesh(
        path: str,
        quality: str = "preview",
        max_tex_size: int = 768,
    ) -> dict[str, Any]:
        return store.prepare_mesh(
            path,
            quality=quality,
            max_tex_size=max_tex_size,
            inline_first_chunk=True,
        )

    @mcp.tool(name="app_get_chunk", meta=APP_ONLY_META)
    def app_get_chunk(blob_id: str, chunk_index: int) -> dict[str, Any]:
        return store.get_chunk(blob_id, int(chunk_index))

    @mcp.tool(name="app_stat_file", meta=APP_ONLY_META)
    def app_stat_file(path: str) -> dict[str, Any]:
        return store.stat_file(path)

    @mcp.tool(name="app_save_snapshot", meta=APP_ONLY_META)
    def app_save_snapshot(
        mesh_path: str,
        png_base64: str,
        camera_info: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        return store.save_snapshot(mesh_path, png_base64, camera_info=camera_info)

    return mcp
