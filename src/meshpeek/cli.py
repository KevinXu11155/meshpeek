"""CLI entrypoint for meshpeek: MCP App server, standalone HTTP viewer, and GLB inspector."""

from __future__ import annotations

import argparse
import json
import sys
import urllib.parse
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from meshpeek.glb_opt import inspect_mesh_file, optimize_glb_for_preview
from meshpeek.server import create_mcp_server, load_app_html
from meshpeek.store import MeshStore


def _cmd_mcp(args: argparse.Namespace) -> None:
    server = create_mcp_server(
        data_dir=args.data_dir,
        default_root=args.root,
    )
    server.run(transport="stdio")


def _cmd_info(args: argparse.Namespace) -> None:
    meta = inspect_mesh_file(args.path)
    out: dict[str, Any] = {"metadata": meta.to_dict()}
    if args.test_preview and meta.format == "glb":
        tmp_out = Path(args.test_preview).expanduser().resolve()
        out["preview_optimization"] = optimize_glb_for_preview(
            args.path,
            tmp_out,
            max_tex_size=args.max_tex_size,
        )
    print(json.dumps(out, indent=2, ensure_ascii=False))


def _cmd_serve(args: argparse.Namespace) -> None:
    target = Path(args.target).expanduser().resolve() if args.target else Path.cwd().resolve()
    initial_file = str(target) if target.is_file() else ""
    initial_compare = str(Path(args.compare).expanduser().resolve()) if args.compare else ""
    root_dir = target.parent if target.is_file() else target

    store = MeshStore(data_dir=args.data_dir, default_root=root_dir)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *msg_args: Any) -> None:
            if args.verbose:
                super().log_message(format, *msg_args)

        def _send_json(self, obj: Any, status: int = 200) -> None:
            body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            try:
                if parsed.path in ("/", "/index.html", "/app.html"):
                    html = load_app_html().encode("utf-8")
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "text/html; charset=utf-8")
                    self.send_header("Content-Length", str(len(html)))
                    if args.strict_csp:
                        self.send_header(
                            "Content-Security-Policy",
                            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; connect-src 'self';",
                        )
                    self.end_headers()
                    self.wfile.write(html)
                    return
                if parsed.path == "/api/init":
                    self._send_json(
                        {
                            "mode": "compare" if initial_compare else ("single" if initial_file else "browser"),
                            "path": initial_file,
                            "compare_path": initial_compare,
                            "root": str(root_dir),
                            "quality": args.quality,
                        }
                    )
                    return
                if parsed.path == "/api/list":
                    dir_p = qs.get("dir", [""])[0]
                    rec = qs.get("recursive", ["1"])[0] != "0"
                    self._send_json(store.list_meshes(dir_p or None, recursive=rec))
                    return
                if parsed.path == "/api/stat":
                    p = qs.get("path", [""])[0]
                    self._send_json(store.stat_file(p))
                    return
                if parsed.path == "/api/prepare":
                    p = qs.get("path", [""])[0]
                    q = qs.get("quality", ["preview"])[0]
                    self._send_json(store.prepare_mesh(p, quality=q, inline_first_chunk=False))
                    return
                if parsed.path == "/api/chunk":
                    blob_id = qs.get("blob_id", [""])[0]
                    idx = int(qs.get("index", ["0"])[0])
                    self._send_json(store.get_chunk(blob_id, idx))
                    return
                if parsed.path == "/api/raw":
                    # Fast raw binary streaming in standalone HTTP mode
                    blob_id = qs.get("blob_id", [""])[0]
                    gz_path = store.cache_dir / f"{blob_id}.glb.gz"
                    if not gz_path.is_file():
                        self._send_json({"error": "blob not found"}, status=404)
                        return
                    data = gz_path.read_bytes()
                    self.send_response(HTTPStatus.OK)
                    self.send_header("Content-Type", "application/octet-stream")
                    self.send_header("Content-Encoding", "gzip")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                    return
                self._send_json({"error": "not found"}, status=404)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)

        def do_POST(self) -> None:
            parsed = urllib.parse.urlparse(self.path)
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length > 0 else b"{}"
            try:
                payload = json.loads(body.decode("utf-8"))
                if parsed.path == "/api/snapshot":
                    res = store.save_snapshot(
                        payload.get("mesh_path", ""),
                        payload.get("png_base64", ""),
                        camera_info=payload.get("camera_info"),
                    )
                    self._send_json(res)
                    return
                self._send_json({"error": "not found"}, status=404)
            except Exception as exc:
                self._send_json({"error": str(exc)}, status=500)

    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    url = f"http://{args.host}:{args.port}/"
    print(f"MeshPeek server running at {url}", file=sys.stderr, flush=True)
    if initial_file:
        print(f"Viewing: {initial_file}", file=sys.stderr, flush=True)
    else:
        print(f"Browsing: {root_dir}", file=sys.stderr, flush=True)
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


def main(argv: list[str] | None = None) -> None:
    parser = argparse.ArgumentParser(
        prog="meshpeek",
        description="Instant remote 3D mesh viewer (MCP App + standalone CLI).",
    )
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_mcp = sub.add_parser("mcp", help="Run the SEP-1865 MCP App stdio server.")
    p_mcp.add_argument("--root", default=None, help="Default root directory for browsing.")
    p_mcp.add_argument("--data-dir", default=None, help="Persistent cache & snapshot directory.")
    p_mcp.set_defaults(func=_cmd_mcp)

    p_serve = sub.add_parser("serve", help="Run standalone HTTP 3D viewer for a file or folder.")
    p_serve.add_argument("target", nargs="?", default="", help="Mesh file or directory to view.")
    p_serve.add_argument("--compare", default="", help="Optional second mesh for side-by-side compare.")
    p_serve.add_argument("--host", default="127.0.0.1")
    p_serve.add_argument("--port", type=int, default=8765)
    p_serve.add_argument("--quality", choices=("preview", "original"), default="preview")
    p_serve.add_argument("--data-dir", default=None)
    p_serve.add_argument("--strict-csp", action="store_true", help="Enforce MCP-App-like strict CSP (blocks fetch(blob:)).")
    p_serve.add_argument("--verbose", action="store_true")
    p_serve.set_defaults(func=_cmd_serve)

    p_info = sub.add_parser("info", help="Inspect mesh metadata and optionally test preview compression.")
    p_info.add_argument("path", help="Path to .glb/.gltf/.obj/.ply/.stl file.")
    p_info.add_argument("--test-preview", default="", help="Optional output path to test GLB preview optimization.")
    p_info.add_argument("--max-tex-size", type=int, default=1024)
    p_info.set_defaults(func=_cmd_info)

    args = parser.parse_args(argv)
    args.func(args)


if __name__ == "__main__":
    main()
