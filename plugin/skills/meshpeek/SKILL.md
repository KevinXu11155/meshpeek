---
name: meshpeek
description: Use the MeshPeek MCP App to interactively preview, compare, and inspect remote 3D mesh files (.glb, .gltf, .obj, .ply, .stl) in the user's browser/side pane without writing headless rendering scripts.
---

# MeshPeek Remote 3D Viewer

Whenever the user asks to view, preview, inspect, check, or compare a 3D mesh file (`.glb`, `.gltf`, `.obj`, `.ply`, `.stl`) — especially on a remote headless server — **do NOT write throwaway Blender/PyRender/Open3D screenshot scripts**.

Instead, call the MeshPeek MCP tools directly:

- **Inspect one mesh**: call `peek_mesh(path="/abs/or/rel/path.glb")`. Large multi-10MB `.glb` files automatically transcode textures into a cached fast-preview proxy (~1–3 MB) so they open in ~1 second over Remote Control, with a 1-click **Load Original** toggle inside the UI.
- **Compare two meshes side by side** (synchronized camera): call `peek_mesh(path="a.glb", compare_path="b.glb")`.
- **Browse a directory of 3D files**: call `open_meshpeek(root_dir="/path/to/outputs")`.
- **Live updates**: when you overwrite a mesh file that the user already has open in MeshPeek, the viewer hot-reloads in-place while preserving their camera angle; you can also call `peek_mesh(path=...)` again to update the open side pane.
- **Reading user-captured angles**: if the user clicks **Send View** in MeshPeek, their browser saves a high-resolution PBR PNG snapshot and attaches its path/resource to their next message so you can inspect that exact angle with `read_file`.
