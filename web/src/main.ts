import './styles.css';
import {
  MeshListItem,
  MeshPeekBridge,
  PrepareResponse,
  ToolPayload,
} from './bridge';
import { MeshViewport, ShadingMode, StudioBackdrop } from './viewer';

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

function compactCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

interface CachedMeshBlob {
  prep: PrepareResponse;
  buffer: ArrayBuffer;
}

const BACKDROPS: StudioBackdrop[] = ['obsidian', 'gallery', 'neutral'];

class MeshPeekApp {
  private readonly bridge = new MeshPeekBridge();
  private readonly leftView: MeshViewport;
  private rightView: MeshViewport | null = null;
  private isSyncingCam = false;

  // In-memory LRU cache (keyed by path|mtime|quality) for 0ms re-open
  private readonly memCache = new Map<string, CachedMeshBlob>();
  private readonly maxCacheEntries = 4;

  // Load cancellation counters (prevent duplicate / out-of-order loads)
  private primarySeq = 0;
  private compareSeq = 0;

  private currentDir = '';
  private parentDir = '';
  private dirLoaded = false;
  private allItems: MeshListItem[] = [];

  private activePath = '';
  private activeMtime = 0;
  private activeQuality: 'preview' | 'original' = 'preview';
  private activePrep: PrepareResponse | null = null;

  private comparePath = '';
  private watchEnabled = true;
  private gridVisible = true;
  private backdropIdx = 0;
  private shading: ShadingMode = 'pbr';

  // DOM
  private readonly btnFiles = document.getElementById('btn-files')!;
  private readonly btnEmptyBrowse = document.getElementById('btn-empty-browse')!;
  private readonly filePopover = document.getElementById('file-popover')!;
  private readonly dirInput = document.getElementById('dir-input') as HTMLInputElement;
  private readonly filterInput = document.getElementById('filter-input') as HTMLInputElement;
  private readonly btnUp = document.getElementById('btn-up')!;
  private readonly btnScan = document.getElementById('btn-scan')!;
  private readonly fileListEl = document.getElementById('file-list')!;

  private readonly meshTitleEl = document.getElementById('mesh-title')!;
  private readonly btnOriginal = document.getElementById('btn-original')!;
  private readonly qualityLabelEl = document.getElementById('quality-label')!;
  private readonly qualityActionEl = document.getElementById('quality-action')!;
  private readonly shadingGroup = document.getElementById('shading-group')!;

  private readonly btnWatch = document.getElementById('btn-watch')!;
  private readonly btnRefresh = document.getElementById('btn-refresh')!;
  private readonly btnBackdrop = document.getElementById('btn-backdrop')!;
  private readonly btnGrid = document.getElementById('btn-grid')!;
  private readonly btnReset = document.getElementById('btn-reset')!;
  private readonly btnCapture = document.getElementById('btn-capture')!;

  private readonly emptyState = document.getElementById('empty-state')!;
  private readonly labelLeft = document.getElementById('label-left')!;
  private readonly paneRight = document.getElementById('pane-right')!;
  private readonly labelRight = document.getElementById('label-right')!;
  private readonly btnCloseCompare = document.getElementById('btn-close-compare')!;

  private readonly progressPill = document.getElementById('progress-pill')!;
  private readonly progressText = document.getElementById('progress-text')!;
  private readonly progressFill = document.getElementById('progress-fill')!;
  private readonly toastEl = document.getElementById('toast')!;
  private readonly statsPill = document.getElementById('stats-pill')!;

  private readonly animBar = document.getElementById('anim-bar')!;
  private readonly btnAnimPlay = document.getElementById('btn-anim-play')!;
  private readonly animSelect = document.getElementById('anim-select') as HTMLSelectElement;
  private readonly animScrub = document.getElementById('anim-scrub') as HTMLInputElement;

  private toastTimer: number | null = null;

  constructor() {
    const leftCanvas = document.getElementById('canvas-left') as HTMLCanvasElement;
    this.leftView = new MeshViewport(leftCanvas, 1.5);
    this.leftView.setOnAnimTick((frac) => {
      if (document.activeElement !== this.animScrub) {
        this.animScrub.value = frac.toFixed(3);
      }
    });

    this.bindEvents();
    this.startWatchLoop();
    void this.init();
  }

  private putCache(key: string, entry: CachedMeshBlob): void {
    if (this.memCache.has(key)) this.memCache.delete(key);
    this.memCache.set(key, entry);
    while (this.memCache.size > this.maxCacheEntries) {
      const oldest = this.memCache.keys().next().value;
      if (oldest) this.memCache.delete(oldest);
    }
  }

  private findCached(path: string, quality: 'preview' | 'original', mtime?: number): CachedMeshBlob | null {
    if (mtime) {
      return this.memCache.get(`${path}|${mtime}|${quality}`) || null;
    }
    return null;
  }

  private togglePopover(open?: boolean): void {
    const shouldOpen = open !== undefined ? open : this.filePopover.classList.contains('hidden');
    this.filePopover.classList.toggle('hidden', !shouldOpen);
    if (shouldOpen && !this.dirLoaded) {
      void this.loadDirectory(this.currentDir);
    }
  }

  private bindEvents(): void {
    this.btnFiles.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePopover();
    });

    this.btnEmptyBrowse.addEventListener('click', (e) => {
      e.stopPropagation();
      this.togglePopover(true);
    });

    document.addEventListener('click', (e) => {
      if (
        !this.filePopover.classList.contains('hidden') &&
        !this.filePopover.contains(e.target as Node) &&
        !this.btnFiles.contains(e.target as Node)
      ) {
        this.togglePopover(false);
      }
    });

    this.btnUp.addEventListener('click', () => {
      if (this.parentDir) void this.loadDirectory(this.parentDir);
    });

    this.btnScan.addEventListener('click', () => {
      void this.loadDirectory(this.dirInput.value.trim());
    });

    this.dirInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') void this.loadDirectory(this.dirInput.value.trim());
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
      if (this.activePath && this.activeQuality === 'preview') {
        void this.loadPrimaryMesh(this.activePath, 'original', true);
      }
    });

    this.btnWatch.addEventListener('click', () => {
      this.watchEnabled = !this.watchEnabled;
      this.btnWatch.classList.toggle('active', this.watchEnabled);
      this.showToast(this.watchEnabled ? 'Live hot-reload on' : 'Live hot-reload paused');
    });

    this.btnRefresh.addEventListener('click', () => {
      if (this.activePath) {
        // Force bypass cache on manual refresh
        this.memCache.clear();
        void this.loadPrimaryMesh(this.activePath, this.activeQuality, true);
      }
    });

    this.btnBackdrop.addEventListener('click', () => {
      this.backdropIdx = (this.backdropIdx + 1) % BACKDROPS.length;
      const bd = BACKDROPS[this.backdropIdx];
      document.body.dataset.backdrop = bd;
      this.leftView.setBackdrop(bd);
      this.rightView?.setBackdrop(bd);
      const labels: Record<StudioBackdrop, string> = {
        obsidian: 'Obsidian Studio',
        gallery: 'Gallery Light',
        neutral: 'Neutral Gray',
      };
      this.showToast(`Backdrop: ${labels[bd]}`, 1500);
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
    this.btnCapture.addEventListener('click', () => void this.handleCapture());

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
      } else if (e.key === 'Escape') {
        this.togglePopover(false);
      }
    });
  }

  private async init(): Promise<void> {
    this.bridge.onPending((label) => {
      this.setProgress(true, label, 8);
    });
    this.bridge.onPayload((payload) => {
      void this.handlePayload(payload);
    });

    const initPayload = await this.bridge.connect();
    if (initPayload) {
      await this.handlePayload(initPayload);
    } else if (!this.activePath) {
      // Opened directly from sidebar with empty args
      try {
        await this.loadDirectory('');
      } catch {
        // Wait for tool result
      }
    }
  }

  private async handlePayload(payload: ToolPayload): Promise<void> {
    if (payload.listing) {
      this.applyListing(payload.listing);
    } else if (payload.root) {
      this.currentDir = payload.root;
      this.dirInput.value = payload.root;
      this.dirLoaded = false;
    }

    if (payload.path) {
      this.togglePopover(false);
      const sameFile = payload.path === this.activePath;
      // Load primary mesh FIRST using 100% of the 4 MCP RPC slots
      await this.loadPrimaryMesh(payload.path, payload.quality || 'preview', sameFile);
      if (payload.compare_path) {
        await this.loadCompareMesh(payload.compare_path);
      }
    } else if (payload.mode === 'browser') {
      this.togglePopover(true);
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
    this.dirLoaded = true;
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
      this.fileListEl.innerHTML = `<div class="empty-hint">No 3D meshes found</div>`;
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
          this.togglePopover(false);
          void this.loadCompareMesh(item.path);
          return;
        }
        this.togglePopover(false);
        void this.loadPrimaryMesh(item.path, 'preview', false);
      });
      this.fileListEl.appendChild(row);
    }
  }

  private setProgress(visible: boolean, text = '', pct = 0): void {
    this.progressPill.classList.toggle('hidden', !visible);
    if (visible) {
      this.progressText.textContent = text;
      this.progressFill.style.width = `${Math.max(5, Math.min(100, pct))}%`;
    }
  }

  private showToast(msg: string, duration = 2200): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.remove('hidden');
    if (this.toastTimer) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.toastEl.classList.add('hidden');
    }, duration);
  }

  private async fetchOrCache(
    path: string,
    quality: 'preview' | 'original',
    isCancelled: () => boolean,
    labelPrefix = '',
  ): Promise<{ prep: PrepareResponse; buffer: ArrayBuffer; cacheHit: boolean }> {
    const shortName = path.split('/').pop() || path;
    this.setProgress(true, `${labelPrefix}${shortName}…`, 12);

    const prep = await this.bridge.prepareMesh(path, quality);
    if (isCancelled()) throw new Error('Cancelled');

    const cacheKey = `${prep.path}|${prep.metadata.mtime_ns}|${prep.effective_quality}`;
    const cached = this.findCached(prep.path, prep.effective_quality, prep.metadata.mtime_ns);
    if (cached) {
      return { prep: cached.prep, buffer: cached.buffer, cacheHit: true };
    }

    const buffer = await this.bridge.fetchMeshBytes(
      prep,
      (loaded, total, done, count) => {
        const pct = 18 + (loaded / Math.max(total, 1)) * 72;
        this.setProgress(
          true,
          `${labelPrefix}${prep.name} · ${done}/${count}`,
          pct,
        );
      },
      isCancelled,
    );
    if (isCancelled()) throw new Error('Cancelled');

    this.putCache(cacheKey, { prep, buffer });
    return { prep, buffer, cacheHit: false };
  }

  private async loadPrimaryMesh(
    path: string,
    quality: 'preview' | 'original',
    preserveCamera: boolean,
  ): Promise<void> {
    const seq = ++this.primarySeq;
    const isCancelled = () => seq !== this.primarySeq;

    try {
      const t0 = performance.now();
      const { prep, buffer, cacheHit } = await this.fetchOrCache(path, quality, isCancelled);
      if (isCancelled()) return;

      this.setProgress(true, `Rendering ${prep.name}…`, 94);
      const stats = await this.leftView.loadFromArrayBuffer(buffer.slice(0), prep.format, preserveCamera);
      if (isCancelled()) return;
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

      // Sleek combined quality pill
      this.btnOriginal.classList.remove('hidden');
      if (prep.effective_quality === 'preview' && prep.optimization.optimized) {
        this.btnOriginal.classList.remove('is-original');
        this.qualityLabelEl.textContent = `Preview ${humanBytes(prep.raw_bytes)}`;
        this.qualityActionEl.textContent = `↗ ${humanBytes(prep.original_bytes)}`;
        this.qualityActionEl.classList.remove('hidden');
        this.btnOriginal.querySelector('.quality-sep')?.classList.remove('hidden');
      } else {
        this.btnOriginal.classList.add('is-original');
        this.qualityLabelEl.textContent = `Original ${humanBytes(prep.original_bytes)}`;
        this.qualityActionEl.classList.add('hidden');
        this.btnOriginal.querySelector('.quality-sep')?.classList.add('hidden');
      }

      // Compact telemetry pill
      const metaParts = [`${compactCount(stats.triangles)} tris`];
      if (prep.metadata.images_count > 0) metaParts.push(`${prep.metadata.images_count} tex`);
      metaParts.push(cacheHit ? 'cached' : `${elapsedMs}ms`);
      this.statsPill.textContent = metaParts.join(' · ');
      this.statsPill.classList.remove('hidden');

      if (stats.animations.length > 0) {
        this.animBar.classList.remove('hidden');
        this.animSelect.innerHTML = stats.animations
          .map((name, idx) => `<option value="${idx}">${name}</option>`)
          .join('');
        this.btnAnimPlay.textContent = '⏸';
      } else {
        this.animBar.classList.add('hidden');
      }

      if (this.dirLoaded) this.renderFileList();
      this.setProgress(false);
    } catch (err: any) {
      if (err?.message === 'Cancelled') return;
      this.setProgress(false);
      this.showToast(`Load error: ${err?.message || String(err)}`, 4000);
    }
  }

  private ensureRightViewport(): MeshViewport {
    if (!this.rightView) {
      const rightCanvas = document.getElementById('canvas-right') as HTMLCanvasElement;
      this.rightView = new MeshViewport(rightCanvas, 1.0);
      this.rightView.setGridVisible(this.gridVisible);
      this.rightView.setBackdrop(BACKDROPS[this.backdropIdx]);
      this.rightView.applyShading(this.shading);

      let leftDragging = false;
      let rightDragging = false;

      this.leftView.controls.addEventListener('start', () => {
        leftDragging = true;
        this.rightView?.setDragMode(true);
      });
      this.leftView.controls.addEventListener('end', () => {
        leftDragging = false;
        window.setTimeout(() => {
          if (!leftDragging && !rightDragging) {
            this.rightView?.setDragMode(false);
            this.rightView?.wake(2);
          }
        }, 150);
      });
      this.rightView.controls.addEventListener('start', () => {
        rightDragging = true;
        this.leftView.setDragMode(true);
      });
      this.rightView.controls.addEventListener('end', () => {
        rightDragging = false;
        window.setTimeout(() => {
          if (!leftDragging && !rightDragging) {
            this.leftView.setDragMode(false);
            this.leftView.wake(2);
          }
        }, 150);
      });

      this.leftView.controls.addEventListener('change', () => {
        if (this.isSyncingCam || !this.rightView || this.paneRight.classList.contains('hidden')) return;
        this.isSyncingCam = true;
        this.rightView.syncCameraFrom(this.leftView, leftDragging);
        this.isSyncingCam = false;
      });
      this.rightView.controls.addEventListener('change', () => {
        if (this.isSyncingCam || !this.rightView || this.paneRight.classList.contains('hidden')) return;
        this.isSyncingCam = true;
        this.leftView.syncCameraFrom(this.rightView, rightDragging);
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
    const seq = ++this.compareSeq;
    const isCancelled = () => seq !== this.compareSeq;

    try {
      this.paneRight.classList.remove('hidden');
      this.labelLeft.classList.remove('hidden');
      const rv = this.ensureRightViewport();
      // Cap both canvases to 1.0 DPR during dual-pane compare to keep 450k+ tris silky smooth
      this.leftView.setMaxDpr(1.0);
      rv.resize();
      // Reframe left to match narrower split-pane aspect ratio cleanly
      this.leftView.frameModel();

      const { prep, buffer } = await this.fetchOrCache(path, 'preview', isCancelled, 'Compare: ');
      if (isCancelled()) return;

      this.setProgress(true, `Rendering ${prep.name}…`, 95);
      await rv.loadFromArrayBuffer(buffer.slice(0), prep.format, false);
      if (isCancelled()) return;

      rv.setCameraState(this.leftView.camera.position, this.leftView.controls.target);
      this.comparePath = prep.path;
      this.labelRight.textContent = prep.name;
      this.setProgress(false);
    } catch (err: any) {
      if (err?.message === 'Cancelled') return;
      this.setProgress(false);
      this.showToast(`Compare error: ${err?.message || String(err)}`, 4000);
    }
  }

  private closeCompare(): void {
    this.compareSeq++;
    this.comparePath = '';
    this.paneRight.classList.add('hidden');
    this.labelLeft.classList.add('hidden');
    this.rightView?.clearModel();
    this.leftView.setMaxDpr(1.25);
    this.leftView.frameModel();
  }

  private startWatchLoop(): void {
    window.setInterval(async () => {
      if (!this.watchEnabled || !this.activePath || document.hidden) return;
      try {
        const st = await this.bridge.statFile(this.activePath);
        if (st.exists && st.mtime_ns && st.mtime_ns !== this.activeMtime) {
          this.showToast(`Updated — reloading ${this.activePrep?.name || ''}…`);
          await this.loadPrimaryMesh(this.activePath, this.activeQuality, true);
        }
      } catch {
        // Ignore transient poll errors
      }
    }, 2500);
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
        this.showToast(`View attached to next agent message`, 2800);
      } else {
        this.showToast(`Saved: ${snapshot.filename}`, 2800);
      }
    } catch (err: any) {
      this.showToast(`Capture failed: ${err?.message || String(err)}`, 3400);
    }
  }
}

new MeshPeekApp();
