import './styles.css';
import {
  MeshListItem,
  MeshPeekBridge,
  PrepareResponse,
  ToolPayload,
} from './bridge';
import { MeshViewport, ShadingMode } from './viewer';

function humanBytes(n: number): string {
  let v = n;
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  while (v >= 1024 && idx < units.length - 1) {
    v /= 1024;
    idx++;
  }
  return idx === 0 ? `${Math.round(v)} B` : `${v.toFixed(1)} ${units[idx]}`;
}

class MeshPeekApp {
  private readonly bridge = new MeshPeekBridge();
  private readonly leftView: MeshViewport;
  private rightView: MeshViewport | null = null;
  private isSyncingCam = false;

  private currentDir = '';
  private parentDir = '';
  private allItems: MeshListItem[] = [];

  private activePath = '';
  private activeMtime = 0;
  private activeQuality: 'preview' | 'original' = 'preview';
  private activePrep: PrepareResponse | null = null;

  private comparePath = '';
  private watchEnabled = true;
  private watchTimer: number | null = null;
  private gridVisible = true;
  private shading: ShadingMode = 'pbr';

  // DOM elements
  private readonly drawer = document.getElementById('drawer')!;
  private readonly btnDrawer = document.getElementById('btn-drawer')!;
  private readonly dirInput = document.getElementById('dir-input') as HTMLInputElement;
  private readonly filterInput = document.getElementById('filter-input') as HTMLInputElement;
  private readonly btnUp = document.getElementById('btn-up')!;
  private readonly btnScan = document.getElementById('btn-scan')!;
  private readonly fileListEl = document.getElementById('file-list')!;

  private readonly meshTitleEl = document.getElementById('mesh-title')!;
  private readonly qualityBadgeEl = document.getElementById('quality-badge')!;
  private readonly btnOriginal = document.getElementById('btn-original')!;
  private readonly shadingGroup = document.getElementById('shading-group')!;

  private readonly btnWatch = document.getElementById('btn-watch')!;
  private readonly btnRefresh = document.getElementById('btn-refresh')!;
  private readonly btnGrid = document.getElementById('btn-grid')!;
  private readonly btnReset = document.getElementById('btn-reset')!;
  private readonly btnCapture = document.getElementById('btn-capture')!;

  private readonly emptyState = document.getElementById('empty-state')!;
  private readonly labelLeft = document.getElementById('label-left')!;
  private readonly paneRight = document.getElementById('pane-right')!;
  private readonly labelRight = document.getElementById('label-right')!;
  private readonly btnCloseCompare = document.getElementById('btn-close-compare')!;

  private readonly progressOverlay = document.getElementById('progress-overlay')!;
  private readonly progressText = document.getElementById('progress-text')!;
  private readonly progressFill = document.getElementById('progress-fill')!;
  private readonly toastEl = document.getElementById('toast')!;
  private readonly statsText = document.getElementById('stats-text')!;

  private readonly animBar = document.getElementById('anim-bar')!;
  private readonly btnAnimPlay = document.getElementById('btn-anim-play')!;
  private readonly animSelect = document.getElementById('anim-select') as HTMLSelectElement;
  private readonly animScrub = document.getElementById('anim-scrub') as HTMLInputElement;

  private toastTimer: number | null = null;

  constructor() {
    const leftCanvas = document.getElementById('canvas-left') as HTMLCanvasElement;
    this.leftView = new MeshViewport(leftCanvas);
    this.leftView.setOnAnimTick((frac) => {
      if (document.activeElement !== this.animScrub) {
        this.animScrub.value = frac.toFixed(3);
      }
    });

    this.bindEvents();
    this.startWatchLoop();
    this.init();
  }

  private bindEvents(): void {
    this.btnDrawer.addEventListener('click', () => {
      this.drawer.classList.toggle('collapsed');
      setTimeout(() => {
        this.leftView.resize();
        this.rightView?.resize();
      }, 20);
    });

    this.btnUp.addEventListener('click', () => {
      if (this.parentDir) this.loadDirectory(this.parentDir);
    });

    this.btnScan.addEventListener('click', () => {
      this.loadDirectory(this.dirInput.value.trim());
    });

    this.dirInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.loadDirectory(this.dirInput.value.trim());
    });

    this.filterInput.addEventListener('input', () => this.renderFileList());

    this.shadingGroup.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement).closest('button[data-mode]') as HTMLButtonElement | null;
      if (!btn) return;
      const mode = btn.dataset.mode as ShadingMode;
      this.shading = mode;
      this.shadingGroup.querySelectorAll('.seg-btn').forEach((el) => {
        el.classList.toggle('active', el === btn);
      });
      this.leftView.applyShading(mode);
      this.rightView?.applyShading(mode);
    });

    this.btnOriginal.addEventListener('click', () => {
      if (this.activePath) {
        this.loadPrimaryMesh(this.activePath, 'original', true);
      }
    });

    this.btnWatch.addEventListener('click', () => {
      this.watchEnabled = !this.watchEnabled;
      this.btnWatch.classList.toggle('active', this.watchEnabled);
      this.showToast(this.watchEnabled ? 'Live hot-reload enabled' : 'Live hot-reload paused');
    });

    this.btnRefresh.addEventListener('click', () => {
      if (this.activePath) {
        this.loadPrimaryMesh(this.activePath, this.activeQuality, true);
      }
    });

    this.btnGrid.addEventListener('click', () => {
      this.gridVisible = !this.gridVisible;
      this.btnGrid.classList.toggle('active', this.gridVisible);
      this.leftView.setGridVisible(this.gridVisible);
      this.rightView?.setGridVisible(this.gridVisible);
    });

    this.btnReset.addEventListener('click', () => {
      this.leftView.resetCamera();
      this.rightView?.resetCamera();
    });

    this.btnCloseCompare.addEventListener('click', () => this.closeCompare());

    this.btnCapture.addEventListener('click', () => this.handleCapture());

    this.btnAnimPlay.addEventListener('click', () => {
      const playing = this.leftView.toggleAnimation();
      this.btnAnimPlay.textContent = playing ? '⏸' : '▶';
    });

    this.animSelect.addEventListener('change', () => {
      this.leftView.selectAnimation(Number(this.animSelect.value), true);
      this.btnAnimPlay.textContent = '⏸';
    });

    this.animScrub.addEventListener('input', () => {
      this.leftView.scrubAnimation(Number(this.animScrub.value));
      this.btnAnimPlay.textContent = '▶';
    });

    window.addEventListener('keydown', (e) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLSelectElement) return;
      if (e.key.toLowerCase() === 'r') {
        this.leftView.resetCamera();
        this.rightView?.resetCamera();
      }
    });
  }

  private async init(): Promise<void> {
    this.bridge.onPayload((payload) => {
      void this.handlePayload(payload);
    });
    const initPayload = await this.bridge.connect();
    if (initPayload) {
      await this.handlePayload(initPayload);
    } else if (!this.activePath) {
      // If opened empty (e.g. global sidebar launch), load default folder listing
      try {
        await this.loadDirectory('');
      } catch {
        // Wait for tool payload
      }
    }
  }

  private async handlePayload(payload: ToolPayload): Promise<void> {
    if (payload.listing) {
      this.applyListing(payload.listing);
    } else if (payload.root && payload.root !== this.currentDir) {
      void this.loadDirectory(payload.root);
    }

    if (payload.path) {
      // Collapse drawer automatically on narrow inline frames when a single file is opened
      if (window.innerWidth < 820 && !this.drawer.classList.contains('collapsed')) {
        this.drawer.classList.add('collapsed');
      }
      const sameFile = payload.path === this.activePath;
      await this.loadPrimaryMesh(
        payload.path,
        payload.quality || 'preview',
        sameFile,
      );
      if (payload.compare_path) {
        await this.loadCompareMesh(payload.compare_path);
      }
    }
  }

  private async loadDirectory(dirPath: string): Promise<void> {
    try {
      const listing = await this.bridge.listMeshes(dirPath, true);
      this.applyListing(listing);
    } catch (err: any) {
      this.fileListEl.innerHTML = `<div class="empty-hint">${err?.message || 'Failed to scan directory'}</div>`;
    }
  }

  private applyListing(listing: { root: string; parent: string; items: MeshListItem[] }): void {
    this.currentDir = listing.root;
    this.parentDir = listing.parent;
    this.dirInput.value = listing.root;
    this.allItems = listing.items || [];
    this.renderFileList();
  }

  private renderFileList(): void {
    const q = this.filterInput.value.trim().toLowerCase();
    const filtered = q
      ? this.allItems.filter(
          (i) => i.name.toLowerCase().includes(q) || i.rel_path.toLowerCase().includes(q),
        )
      : this.allItems;

    if (filtered.length === 0) {
      this.fileListEl.innerHTML = `<div class="empty-hint">No .glb / .obj / .ply / .stl files found</div>`;
      return;
    }

    this.fileListEl.innerHTML = '';
    for (const item of filtered) {
      const row = document.createElement('div');
      row.className = 'file-item' + (item.path === this.activePath ? ' active' : '');
      row.innerHTML = `
        <div class="file-meta">
          <div class="file-name" title="${item.rel_path}">${item.name}</div>
          <div class="file-sub">${item.format.toUpperCase()} · ${humanBytes(item.file_size)}</div>
        </div>
        <button class="vs-btn" title="Compare side-by-side">VS</button>
      `;
      row.addEventListener('click', (e) => {
        if ((e.target as HTMLElement).classList.contains('vs-btn')) {
          e.stopPropagation();
          void this.loadCompareMesh(item.path);
          return;
        }
        void this.loadPrimaryMesh(item.path, 'preview', false);
      });
      this.fileListEl.appendChild(row);
    }
  }

  private setProgress(visible: boolean, text = '', pct = 0): void {
    this.progressOverlay.classList.toggle('hidden', !visible);
    if (visible) {
      this.progressText.textContent = text;
      this.progressFill.style.width = `${Math.max(4, Math.min(100, pct))}%`;
    }
  }

  private showToast(msg: string, duration = 2600): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.remove('hidden');
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('hidden');
    }, duration);
  }

  private async loadPrimaryMesh(
    path: string,
    quality: 'preview' | 'original',
    preserveCamera: boolean,
  ): Promise<void> {
    try {
      this.setProgress(true, `Preparing ${path.split('/').pop()}…`, 10);
      const t0 = performance.now();
      const prep = await this.bridge.prepareMesh(path, quality);

      const bytes = await this.bridge.fetchMeshBytes(prep, (loaded, total, done, count) => {
        const pct = 15 + (loaded / Math.max(total, 1)) * 75;
        this.setProgress(
          true,
          `Streaming ${prep.name} (${done}/${count} · ${humanBytes(loaded)} / ${humanBytes(total)})`,
          pct,
        );
      });

      this.setProgress(true, `Decoding ${prep.name} on GPU…`, 95);
      const stats = await this.leftView.loadFromArrayBuffer(bytes, prep.format, preserveCamera);
      const elapsedMs = Math.round(performance.now() - t0);

      this.activePath = prep.path;
      this.activeMtime = prep.metadata.mtime_ns;
      this.activeQuality = prep.effective_quality;
      this.activePrep = prep;

      this.emptyState.classList.add('hidden');
      this.meshTitleEl.textContent = prep.name;
      this.meshTitleEl.title = prep.path;
      this.labelLeft.textContent = prep.name;
      this.labelLeft.classList.toggle('hidden', !this.comparePath);

      // Update quality badge & original button
      this.qualityBadgeEl.classList.remove('hidden');
      if (prep.effective_quality === 'preview' && prep.optimization.optimized) {
        this.qualityBadgeEl.textContent = `Preview ${humanBytes(prep.raw_bytes)} (-${prep.optimization.savings_pct}%)`;
        this.btnOriginal.classList.remove('hidden');
        this.btnOriginal.textContent = `Load Original (${humanBytes(prep.original_bytes)})`;
      } else {
        this.qualityBadgeEl.textContent = `Original ${humanBytes(prep.original_bytes)}`;
        this.btnOriginal.classList.add('hidden');
      }

      // Status stats
      const parts = [
        `${stats.triangles.toLocaleString()} tris`,
        `${stats.vertices.toLocaleString()} verts`,
        `${stats.meshes} meshes`,
      ];
      if (prep.metadata.images_count > 0) {
        parts.push(`${prep.metadata.images_count} textures (max ${prep.metadata.max_texture_dim}px)`);
      }
      parts.push(`wire ${humanBytes(prep.compressed_bytes)} in ${elapsedMs}ms`);
      this.statsText.textContent = parts.join(' · ');

      // Animation controls
      if (stats.animations.length > 0) {
        this.animBar.classList.remove('hidden');
        this.animSelect.innerHTML = stats.animations
          .map((name, idx) => `<option value="${idx}">${name}</option>`)
          .join('');
        this.btnAnimPlay.textContent = '⏸';
      } else {
        this.animBar.classList.add('hidden');
      }

      this.renderFileList();
      this.setProgress(false);
    } catch (err: any) {
      this.setProgress(false);
      this.showToast(`Load error: ${err?.message || String(err)}`, 4200);
    }
  }

  private ensureRightViewport(): MeshViewport {
    if (!this.rightView) {
      const rightCanvas = document.getElementById('canvas-right') as HTMLCanvasElement;
      this.rightView = new MeshViewport(rightCanvas);
      this.rightView.setGridVisible(this.gridVisible);
      this.rightView.applyShading(this.shading);

      // Bidirectional synced camera controls
      this.leftView.controls.addEventListener('change', () => {
        if (this.isSyncingCam || !this.rightView || this.paneRight.classList.contains('hidden')) return;
        this.isSyncingCam = true;
        this.rightView.setCameraState(this.leftView.camera.position, this.leftView.controls.target);
        this.isSyncingCam = false;
      });
      this.rightView.controls.addEventListener('change', () => {
        if (this.isSyncingCam || !this.rightView || this.paneRight.classList.contains('hidden')) return;
        this.isSyncingCam = true;
        this.leftView.setCameraState(this.rightView.camera.position, this.rightView.controls.target);
        this.isSyncingCam = false;
      });
    }
    return this.rightView;
  }

  private async loadCompareMesh(path: string): Promise<void> {
    if (!this.activePath) {
      await this.loadPrimaryMesh(path, 'preview', false);
      return;
    }
    try {
      this.paneRight.classList.remove('hidden');
      this.labelLeft.classList.remove('hidden');
      const rv = this.ensureRightViewport();
      this.leftView.resize();
      rv.resize();

      this.setProgress(true, `Preparing compare ${path.split('/').pop()}…`, 10);
      const prep = await this.bridge.prepareMesh(path, 'preview');
      const bytes = await this.bridge.fetchMeshBytes(prep, (loaded, total, done, count) => {
        this.setProgress(
          true,
          `Streaming compare ${prep.name} (${done}/${count})`,
          15 + (loaded / Math.max(total, 1)) * 75,
        );
      });
      await rv.loadFromArrayBuffer(bytes, prep.format, false);
      rv.setCameraState(this.leftView.camera.position, this.leftView.controls.target);
      this.comparePath = prep.path;
      this.labelRight.textContent = `Compare: ${prep.name}`;
      this.setProgress(false);
    } catch (err: any) {
      this.setProgress(false);
      this.showToast(`Compare error: ${err?.message || String(err)}`, 4000);
    }
  }

  private closeCompare(): void {
    this.comparePath = '';
    this.paneRight.classList.add('hidden');
    this.labelLeft.classList.add('hidden');
    this.rightView?.clearModel();
    this.leftView.resize();
  }

  private startWatchLoop(): void {
    this.watchTimer = window.setInterval(async () => {
      if (!this.watchEnabled || !this.activePath || document.hidden) return;
      try {
        const st = await this.bridge.statFile(this.activePath);
        if (st.exists && st.mtime_ns && st.mtime_ns !== this.activeMtime) {
          this.showToast(`File updated — hot-reloading ${this.activePrep?.name || ''}…`);
          await this.loadPrimaryMesh(this.activePath, this.activeQuality, true);
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 2200);
  }

  private async handleCapture(): Promise<void> {
    if (!this.activePath) {
      this.showToast('Load a mesh first');
      return;
    }
    try {
      const pngDataUrl = this.leftView.capturePngDataUrl();
      const cam = this.leftView.getCameraSnapshot();
      const { snapshot, attachedToContext } = await this.bridge.saveAndAttachSnapshot(
        this.activePath,
        pngDataUrl,
        cam,
      );
      if (attachedToContext) {
        this.showToast(`Attached view to next agent message (${snapshot.filename})`, 3400);
      } else {
        this.showToast(`Saved snapshot: ${snapshot.snapshot_path}`, 3400);
      }
    } catch (err: any) {
      this.showToast(`Capture failed: ${err?.message || String(err)}`, 3600);
    }
  }
}

new MeshPeekApp();
