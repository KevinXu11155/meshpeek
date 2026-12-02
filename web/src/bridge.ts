import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

export interface MeshListItem {
  path: string;
  rel_path: string;
  name: string;
  format: string;
  file_size: number;
  mtime_ns: number;
}

export interface MeshListResponse {
  root: string;
  parent: string;
  count: number;
  truncated: boolean;
  items: MeshListItem[];
}

export interface MeshMetadata {
  path: string;
  name: string;
  format: string;
  file_size: number;
  mtime_ns: number;
  vertex_count: number;
  triangle_count: number;
  meshes_count: number;
  nodes_count: number;
  materials_count: number;
  textures_count: number;
  images_count: number;
  total_image_bytes: number;
  max_texture_dim: number;
  animations: string[];
  extensions_used: string[];
  bounds_min: number[] | null;
  bounds_max: number[] | null;
  extent: number[] | null;
  is_draco: boolean;
  is_meshopt: boolean;
}

export interface PrepareResponse {
  blob_id: string;
  path: string;
  name: string;
  format: string;
  requested_quality: 'preview' | 'original';
  effective_quality: 'preview' | 'original';
  can_load_original: boolean;
  original_bytes: number;
  raw_bytes: number;
  compressed_bytes: number;
  compression: 'gzip';
  chunk_size: number;
  num_chunks: number;
  optimization: {
    optimized: boolean;
    original_bytes: number;
    preview_bytes: number;
    images_transcoded: number;
    savings_pct: number;
  };
  metadata: MeshMetadata;
}

export interface StatResponse {
  exists: boolean;
  path: string;
  file_size: number;
  mtime_ns: number;
}

export interface SnapshotResponse {
  snapshot_path: string;
  filename: string;
  size_bytes: number;
  mesh_path: string;
  resource_uri: string;
}

export interface ToolPayload {
  mode?: 'single' | 'compare' | 'browser';
  path?: string;
  compare_path?: string;
  quality?: 'preview' | 'original';
  title?: string;
  root?: string;
  listing?: MeshListResponse;
}

function decodeBase64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function gunzipBytes(compressed: Uint8Array): Promise<ArrayBuffer> {
  if (typeof DecompressionStream === 'undefined') {
    throw new Error('Browser lacks native DecompressionStream(gzip).');
  }
  const ds = new DecompressionStream('gzip');
  const writer = ds.writable.getWriter();
  writer.write(compressed as unknown as BufferSource);
  writer.close();
  return new Response(ds.readable).arrayBuffer();
}

function parseServerToolResult<T>(res: any): T {
  if (res?.isError) {
    const msg = res?.content?.map((c: any) => c.text).join('\n') || 'Server tool failed';
    throw new Error(msg);
  }
  if (res?.structuredContent !== undefined) {
    return res.structuredContent as T;
  }
  const textBlock = res?.content?.find((c: any) => c.type === 'text' && typeof c.text === 'string');
  if (textBlock) {
    return JSON.parse(textBlock.text) as T;
  }
  return res as T;
}

export class MeshPeekBridge {
  public isMcpHost = false;
  public canUpdateModelContext = false;
  private app: App | null = null;
  private onPayloadCb: ((payload: ToolPayload) => void) | null = null;

  public onPayload(cb: (payload: ToolPayload) => void): void {
    this.onPayloadCb = cb;
  }

  public async connect(): Promise<ToolPayload | null> {
    const insideIframe = window.parent !== window;
    if (insideIframe) {
      try {
        const app = new App({ name: 'MeshPeek', version: '0.1.0' }, {});
        this.app = app;

        app.ontoolinput = ({ arguments: args }: any) => {
          if (args && (args.path || args.root_dir)) {
            this.onPayloadCb?.({
              mode: args.compare_path ? 'compare' : args.path ? 'single' : 'browser',
              path: args.path || '',
              compare_path: args.compare_path || '',
              root: args.root_dir || '',
              quality: args.quality === 'original' ? 'original' : 'preview',
            });
          }
        };

        app.ontoolresult = (result: any) => {
          const sc = result?.structuredContent as ToolPayload | undefined;
          if (sc) {
            this.onPayloadCb?.(sc);
          }
        };

        app.onhostcontextchanged = (ctx: any) => {
          if (ctx?.theme) applyDocumentTheme(ctx.theme);
          if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        };

        // Guard connect() with a short timeout so standalone browsers fall back smoothly.
        await Promise.race([
          app.connect(),
          new Promise((_, reject) => setTimeout(() => reject(new Error('MCP host timeout')), 2500)),
        ]);

        this.isMcpHost = true;
        const ctx = app.getHostContext();
        if (ctx?.theme) applyDocumentTheme(ctx.theme);
        if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
        const caps: any = app.getHostCapabilities() || {};
        this.canUpdateModelContext = Boolean(caps.updateModelContext);
        return null;
      } catch {
        this.app = null;
        this.isMcpHost = false;
      }
    }

    // Standalone HTTP fallback mode (`meshpeek serve`)
    try {
      const resp = await fetch('/api/init');
      if (resp.ok) {
        return (await resp.json()) as ToolPayload;
      }
    } catch {
      // Static preview without backend
    }
    return null;
  }

  private async callTool<T>(name: string, args: Record<string, any>): Promise<T> {
    if (!this.app) throw new Error('MCP App not connected');
    const res = await this.app.callServerTool({ name, arguments: args });
    return parseServerToolResult<T>(res);
  }

  public async listMeshes(dirPath = '', recursive = true): Promise<MeshListResponse> {
    if (this.isMcpHost) {
      return this.callTool<MeshListResponse>('app_list_meshes', {
        dir_path: dirPath,
        recursive,
        limit: 200,
      });
    }
    const qs = new URLSearchParams({ dir: dirPath, recursive: recursive ? '1' : '0' });
    const resp = await fetch(`/api/list?${qs}`);
    if (!resp.ok) throw new Error(await resp.text());
    return resp.json();
  }

  public async statFile(path: string): Promise<StatResponse> {
    if (this.isMcpHost) {
      return this.callTool<StatResponse>('app_stat_file', { path });
    }
    const qs = new URLSearchParams({ path });
    const resp = await fetch(`/api/stat?${qs}`);
    if (!resp.ok) throw new Error(await resp.text());
    return resp.json();
  }

  public async prepareMesh(
    path: string,
    quality: 'preview' | 'original' = 'preview',
  ): Promise<PrepareResponse> {
    if (this.isMcpHost) {
      return this.callTool<PrepareResponse>('app_prepare_mesh', {
        path,
        quality,
      });
    }
    const qs = new URLSearchParams({ path, quality });
    const resp = await fetch(`/api/prepare?${qs}`);
    if (!resp.ok) throw new Error(await resp.text());
    return resp.json();
  }

  public async fetchMeshBytes(
    prep: PrepareResponse,
    onProgress?: (loadedBytes: number, totalBytes: number, doneChunks: number, totalChunks: number) => void,
  ): Promise<ArrayBuffer> {
    if (!this.isMcpHost) {
      // Fast direct binary HTTP download (browser auto-decompresses Content-Encoding: gzip!)
      const resp = await fetch(`/api/raw?blob_id=${encodeURIComponent(prep.blob_id)}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      onProgress?.(prep.compressed_bytes, prep.compressed_bytes, 1, 1);
      return resp.arrayBuffer();
    }

    // MCP App mode: 4-way parallel chunked streaming (strictly respects host 4-in-flight cap!)
    const totalChunks = prep.num_chunks;
    const parts: Uint8Array[] = new Array(totalChunks);
    let nextIdx = 0;
    let doneChunks = 0;
    let loadedBytes = 0;

    const workerCount = Math.min(4, totalChunks);
    const workers = Array.from({ length: workerCount }, async () => {
      while (true) {
        const idx = nextIdx++;
        if (idx >= totalChunks) break;
        const chunk = await this.callTool<{ data_b64: string; byte_length: number }>(
          'app_get_chunk',
          { blob_id: prep.blob_id, chunk_index: idx },
        );
        const bytes = decodeBase64ToBytes(chunk.data_b64);
        parts[idx] = bytes;
        doneChunks += 1;
        loadedBytes += bytes.byteLength;
        onProgress?.(loadedBytes, prep.compressed_bytes, doneChunks, totalChunks);
      }
    });

    await Promise.all(workers);

    const totalLen = parts.reduce((acc, p) => acc + p.byteLength, 0);
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const p of parts) {
      merged.set(p, offset);
      offset += p.byteLength;
    }
    return gunzipBytes(merged);
  }

  public async saveAndAttachSnapshot(
    meshPath: string,
    pngDataUrl: string,
    cameraInfo: Record<string, any>,
  ): Promise<{ snapshot: SnapshotResponse; attachedToContext: boolean }> {
    let snapshot: SnapshotResponse;
    if (this.isMcpHost) {
      snapshot = await this.callTool<SnapshotResponse>('app_save_snapshot', {
        mesh_path: meshPath,
        png_base64: pngDataUrl,
        camera_info: cameraInfo,
      });
    } else {
      const resp = await fetch('/api/snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mesh_path: meshPath,
          png_base64: pngDataUrl,
          camera_info: cameraInfo,
        }),
      });
      if (!resp.ok) throw new Error(await resp.text());
      snapshot = await resp.json();
    }

    let attachedToContext = false;
    if (this.isMcpHost && this.app && this.canUpdateModelContext) {
      try {
        const summary = [
          `MeshPeek viewport snapshot captured for \`${meshPath}\`.`,
          `Snapshot file: \`${snapshot.snapshot_path}\``,
          `Shading: ${cameraInfo.shading || 'pbr'} | Camera pos: [${(cameraInfo.position || []).join(', ')}] -> target: [${(cameraInfo.target || []).join(', ')}]`,
        ].join('\n');

        await this.app.updateModelContext({
          content: [
            { type: 'text', text: summary },
            {
              type: 'resource_link',
              uri: snapshot.resource_uri,
              name: snapshot.filename,
              mimeType: 'image/png',
            } as any,
          ],
        });
        attachedToContext = true;
      } catch {
        attachedToContext = false;
      }
    }
    return { snapshot, attachedToContext };
  }
}
