import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { OBJLoader } from 'three/examples/jsm/loaders/OBJLoader.js';
import { PLYLoader } from 'three/examples/jsm/loaders/PLYLoader.js';
import { STLLoader } from 'three/examples/jsm/loaders/STLLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { InThreadDracoLoader } from './inthread_draco';

export type ShadingMode = 'pbr' | 'clay' | 'normal' | 'wire' | 'uv';
export type StudioBackdrop = 'obsidian' | 'gallery' | 'neutral';

export interface LoadedSceneStats {
  triangles: number;
  vertices: number;
  meshes: number;
  animations: string[];
}

export interface CameraSnapshot {
  position: number[];
  target: number[];
  shading: ShadingMode;
}

// Single shared pure-JS Draco decoder (lazy-initialized only when Draco GLB is opened)
let sharedDraco: InThreadDracoLoader | null = null;
function getSharedDraco(): InThreadDracoLoader {
  if (!sharedDraco) sharedDraco = new InThreadDracoLoader();
  return sharedDraco;
}

const WEBGL_FILTERS: Record<number, number> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9985: THREE.LinearMipmapNearestFilter,
  9986: THREE.NearestMipmapLinearFilter,
  9987: THREE.LinearMipmapLinearFilter,
};

const WEBGL_WRAPPINGS: Record<number, number> = {
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
  10497: THREE.RepeatWrapping,
};

/**
 * CSP-safe embedded GLB texture decoder plugin for Three.js GLTFLoader.
 * Decodes bufferView Blobs directly via `createImageBitmap(blob)` (zero `fetch('blob:...')`
 * calls, 100% immune to Antigravity's `default-src 'none'` iframe CSP).
 */
function registerCspSafeTextures(loader: GLTFLoader): void {
  loader.register((parser: any) => ({
    name: 'MESHPEEK_CSP_SAFE_TEXTURE',
    loadTexture(textureIndex: number) {
      const json = parser.json;
      const textureDef = json.textures?.[textureIndex];
      if (!textureDef) return null;
      const sourceIndex =
        textureDef.extensions?.EXT_texture_webp?.source ?? textureDef.source;
      const sourceDef = json.images?.[sourceIndex];
      if (!sourceDef || sourceDef.bufferView === undefined) return null;

      const cacheKey = `mp_csp:${sourceIndex}:${textureDef.sampler ?? -1}`;
      if (parser.textureCache[cacheKey]) {
        return parser.textureCache[cacheKey];
      }

      const promise = parser
        .getDependency('bufferView', sourceDef.bufferView)
        .then(async (bufferView: ArrayBuffer) => {
          const blob = new Blob([bufferView], {
            type: sourceDef.mimeType || 'image/png',
          });
          let imageSource: ImageBitmap | HTMLImageElement;
          try {
            if (typeof createImageBitmap === 'function') {
              imageSource = await createImageBitmap(blob);
            } else {
              throw new Error('no createImageBitmap');
            }
          } catch {
            imageSource = await new Promise<HTMLImageElement>((resolve, reject) => {
              const url = URL.createObjectURL(blob);
              const img = new Image();
              img.onload = () => {
                URL.revokeObjectURL(url);
                resolve(img);
              };
              img.onerror = (err) => {
                URL.revokeObjectURL(url);
                reject(err);
              };
              img.src = url;
            });
          }

          const texture = new THREE.Texture(imageSource);
          texture.flipY = false;
          texture.name = textureDef.name || sourceDef.name || '';
          const samplers = json.samplers || [];
          const sampler = samplers[textureDef.sampler] || {};
          texture.magFilter = (WEBGL_FILTERS[sampler.magFilter] || THREE.LinearFilter) as any;
          texture.minFilter = (WEBGL_FILTERS[sampler.minFilter] || THREE.LinearMipmapLinearFilter) as any;
          texture.wrapS = (WEBGL_WRAPPINGS[sampler.wrapS] || THREE.RepeatWrapping) as any;
          texture.wrapT = (WEBGL_WRAPPINGS[sampler.wrapT] || THREE.RepeatWrapping) as any;
          texture.generateMipmaps =
            texture.minFilter !== THREE.NearestFilter &&
            texture.minFilter !== THREE.LinearFilter;
          texture.needsUpdate = true;
          parser.associations.set(texture, { textures: textureIndex });
          return texture;
        });

      parser.textureCache[cacheKey] = promise;
      return promise;
    },
  }));
}

let sharedUvTex: THREE.CanvasTexture | null = null;
function getUvCheckerTexture(): THREE.CanvasTexture {
  if (sharedUvTex) return sharedUvTex;
  const size = 512;
  const cells = 8;
  const step = size / cells;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const palette = ['#2563eb', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6'];
  for (let y = 0; y < cells; y++) {
    for (let x = 0; x < cells; x++) {
      const dark = (x + y) % 2 === 0;
      ctx.fillStyle = dark ? '#1f2937' : '#e5e7eb';
      ctx.fillRect(x * step, y * step, step, step);
      ctx.strokeStyle = palette[(x + y) % palette.length];
      ctx.lineWidth = 2;
      ctx.strokeRect(x * step + 2, y * step + 2, step - 4, step - 4);
      ctx.fillStyle = dark ? '#93c5fd' : '#1e3a8a';
      ctx.font = 'bold 16px monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${String.fromCharCode(65 + x)}${y + 1}`, x * step + step / 2, y * step + step / 2);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  sharedUvTex = tex;
  return tex;
}

function createRadialStudioGrid(): { mesh: THREE.Mesh; material: THREE.ShaderMaterial } {
  const geom = new THREE.PlaneGeometry(10, 10, 1, 1);
  geom.rotateX(-Math.PI / 2);
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uColorMinor: { value: new THREE.Color(0xffffff) },
      uColorMajor: { value: new THREE.Color(0xffffff) },
      uOpacityMinor: { value: 0.06 },
      uOpacityMajor: { value: 0.13 },
    },
    vertexShader: `
      varying vec3 vWorldPos;
      void main() {
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: `
      varying vec3 vWorldPos;
      uniform vec3 uColorMinor;
      uniform vec3 uColorMajor;
      uniform float uOpacityMinor;
      uniform float uOpacityMajor;
      float gridLine(vec2 coord, float scale) {
        vec2 c = coord / scale;
        vec2 grid = abs(fract(c - 0.5) - 0.5) / fwidth(c);
        return 1.0 - min(min(grid.x, grid.y), 1.0);
      }
      void main() {
        float dist = length(vWorldPos.xz);
        float fade = 1.0 - smoothstep(1.3, 4.2, dist);
        if (fade <= 0.001) discard;
        float minor = gridLine(vWorldPos.xz, 0.25);
        float major = gridLine(vWorldPos.xz, 1.0);
        float alpha = max(minor * uOpacityMinor, major * uOpacityMajor) * fade;
        gl_FragColor = vec4(mix(uColorMinor, uColorMajor, major), alpha);
      }
    `,
  });
  const mesh = new THREE.Mesh(geom, material);
  mesh.position.y = -0.001;
  mesh.matrixAutoUpdate = false;
  mesh.updateMatrix();
  mesh.renderOrder = -2;
  return { mesh, material };
}

function createContactShadow(): THREE.Mesh {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  grad.addColorStop(0, 'rgba(0, 0, 0, 0.42)');
  grad.addColorStop(0.55, 'rgba(0, 0, 0, 0.14)');
  grad.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  const geom = new THREE.PlaneGeometry(2.6, 2.6);
  geom.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({
    map: tex,
    transparent: true,
    depthWrite: false,
    opacity: 0.72,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.y = 0.0005;
  mesh.renderOrder = -1;
  mesh.visible = false;
  return mesh;
}

const BACKDROP_COLORS: Record<StudioBackdrop, number> = {
  obsidian: 0x16181d,
  gallery: 0xedeff4,
  neutral: 0x35373f,
};

interface SceneSlot {
  scene: THREE.Scene;
  grid: { mesh: THREE.Mesh; material: THREE.ShaderMaterial };
  shadow: THREE.Mesh;
  modelRoot: THREE.Group | null;
  wireOverlay: THREE.Group | null;
  mixer: THREE.AnimationMixer | null;
  clips: THREE.AnimationClip[];
  activeAction: THREE.AnimationAction | null;
  radius: number;
  center: THREE.Vector3;
}

/**
 * Single-WebGL-Context Opaque 3D Studio Engine with hardware scissor split-screen.
 *
 * Why single context + opaque canvas + scissor split?
 * - 1 GPU context, 1 PMREM studio environment, 1 swapchain, 1 OrbitControls, 1 RAF pass.
 * - Zero alpha compositing overhead (`alpha: false`), zero dual-context stalls,
 *   zero shader recompilation on drag, and mathematically locked side-by-side compare!
 */
export class MeshStage {
  public readonly canvas: HTMLCanvasElement;
  public readonly renderer: THREE.WebGLRenderer;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly controls: OrbitControls;

  private readonly pmrem: THREE.PMREMGenerator;
  private readonly envRT: THREE.WebGLRenderTarget;
  private readonly leftSlot: SceneSlot;
  private readonly rightSlot: SceneSlot;
  private readonly clock = new THREE.Clock();

  private readonly clayMat = new THREE.MeshStandardMaterial({
    color: 0xdadce2,
    roughness: 0.56,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  private readonly normalMat = new THREE.MeshNormalMaterial({ side: THREE.DoubleSide });
  private readonly wireBaseMat = new THREE.MeshStandardMaterial({
    color: 0x151820,
    roughness: 0.88,
    metalness: 0.05,
    polygonOffset: true,
    polygonOffsetFactor: 1,
    polygonOffsetUnits: 1,
    side: THREE.DoubleSide,
  });
  private readonly wireLineMat = new THREE.MeshBasicMaterial({
    color: 0x60a5fa,
    wireframe: true,
    transparent: true,
    opacity: 0.82,
  });
  private readonly uvMat = new THREE.MeshStandardMaterial({
    map: getUvCheckerTexture(),
    roughness: 0.65,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });

  private compareActive = false;
  private gridVisible = true;
  private animPlaying = true;
  private shadingMode: ShadingMode = 'pbr';
  private backdrop: StudioBackdrop = 'obsidian';
  private width = 1;
  private height = 1;

  // On-demand RAF scheduling + FPS telemetry
  private rafId = 0;
  private activeFrames = 0;
  private isPointerDown = false;
  private lastRenderMs = 0;
  private resizeObserver: ResizeObserver;
  private onAnimTickCb: ((progress: number) => void) | null = null;

  constructor(canvas: HTMLCanvasElement) {
    this.canvas = canvas;

    // Opaque single WebGL2 context (fastest hardware swapchain path, zero alpha readback!)
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: false,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 1.25));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.transmissionResolutionScale = 0.25;
    this.renderer.setClearColor(BACKDROP_COLORS.obsidian, 1);

    // Single shared studio PMREM IBL
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envRT = this.pmrem.fromScene(new RoomEnvironment(), 0.04);

    this.leftSlot = this.createSlot();
    this.rightSlot = this.createSlot();

    this.camera = new THREE.PerspectiveCamera(40, 1, 0.01, 200);
    this.camera.position.set(2.4, 1.6, 2.7);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.14;
    this.controls.target.set(0, 0.55, 0);
    this.controls.maxDistance = 40;
    this.controls.minDistance = 0.1;

    this.controls.addEventListener('start', () => {
      this.isPointerDown = true;
      this.wake(10);
    });
    this.controls.addEventListener('end', () => {
      this.isPointerDown = false;
      this.wake(18);
    });
    this.controls.addEventListener('change', () => {
      this.wake(6);
    });

    this.resizeObserver = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }
    this.resize();
  }

  private createSlot(): SceneSlot {
    const scene = new THREE.Scene();
    scene.background = new THREE.Color(BACKDROP_COLORS.obsidian);
    scene.environment = this.envRT.texture;
    scene.environmentIntensity = 0.92;

    const keyLight = new THREE.DirectionalLight(0xffffff, 0.35);
    keyLight.position.set(4.5, 7.5, 5.5);
    scene.add(keyLight);

    const grid = createRadialStudioGrid();
    scene.add(grid.mesh);

    const shadow = createContactShadow();
    scene.add(shadow);

    return {
      scene,
      grid,
      shadow,
      modelRoot: null,
      wireOverlay: null,
      mixer: null,
      clips: [],
      activeAction: null,
      radius: 1.15,
      center: new THREE.Vector3(0, 0.55, 0),
    };
  }

  public getLastRenderMs(): number {
    return Math.round(this.lastRenderMs);
  }

  public wake(frames = 6): void {
    this.activeFrames = Math.max(this.activeFrames, frames);
    if (!this.rafId) {
      this.clock.getDelta();
      this.rafId = requestAnimationFrame(() => this.tick());
    }
  }

  private renderFrame(): void {
    const t0 = performance.now();
    const w = this.width;
    const h = this.height;

    if (!this.compareActive) {
      this.renderer.setScissorTest(false);
      this.renderer.setViewport(0, 0, w, h);
      this.camera.aspect = Math.max(w / Math.max(h, 1), 0.25);
      this.camera.updateProjectionMatrix();
      this.renderer.render(this.leftSlot.scene, this.camera);
    } else {
      const half = Math.floor(w / 2);
      const rightW = w - half;
      this.renderer.setScissorTest(true);

      // Left half
      this.camera.aspect = Math.max(half / Math.max(h, 1), 0.25);
      this.camera.updateProjectionMatrix();
      this.renderer.setViewport(0, 0, half, h);
      this.renderer.setScissor(0, 0, half, h);
      this.renderer.render(this.leftSlot.scene, this.camera);

      // Right half (exact same camera, 100% zero-lag lockstep!)
      this.camera.aspect = Math.max(rightW / Math.max(h, 1), 0.25);
      this.camera.updateProjectionMatrix();
      this.renderer.setViewport(half, 0, rightW, h);
      this.renderer.setScissor(half, 0, rightW, h);
      this.renderer.render(this.rightSlot.scene, this.camera);
    }
    this.lastRenderMs = performance.now() - t0;
  }

  private tick(): void {
    this.rafId = 0;
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const leftAnim = Boolean(this.leftSlot.mixer && this.leftSlot.activeAction && this.animPlaying);
    if (leftAnim && this.leftSlot.mixer && this.leftSlot.activeAction) {
      this.leftSlot.mixer.update(dt);
      const dur = this.leftSlot.activeAction.getClip().duration || 1;
      this.onAnimTickCb?.((this.leftSlot.activeAction.time % dur) / dur);
    }

    this.controls.update();
    this.renderFrame();

    if (this.activeFrames > 0) this.activeFrames--;
    if (leftAnim || this.isPointerDown || this.activeFrames > 0) {
      this.rafId = requestAnimationFrame(() => this.tick());
    }
  }

  public setOnAnimTick(cb: (progress: number) => void): void {
    this.onAnimTickCb = cb;
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    this.width = Math.max(1, parent.clientWidth);
    this.height = Math.max(1, parent.clientHeight);
    this.renderer.setSize(this.width, this.height, false);
    this.wake(2);
  }

  public setCompareActive(active: boolean): void {
    this.compareActive = active;
    // Slight DPR trim in dual-pane 450k-tri mode keeps dragging effortless without reallocating on clicks
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, active ? 1.0 : 1.25));
    this.renderer.setSize(this.width, this.height, false);
    if (!active) {
      this.clearSlot(this.rightSlot);
    }
    this.frameModel();
  }

  public setBackdrop(backdrop: StudioBackdrop): void {
    this.backdrop = backdrop;
    const bgHex = BACKDROP_COLORS[backdrop];
    this.renderer.setClearColor(bgHex, 1);

    for (const slot of [this.leftSlot, this.rightSlot]) {
      slot.scene.background = new THREE.Color(bgHex);
      const u = slot.grid.material.uniforms;
      if (backdrop === 'gallery') {
        u.uColorMinor.value.set(0x0f172a);
        u.uColorMajor.value.set(0x0f172a);
        u.uOpacityMinor.value = 0.06;
        u.uOpacityMajor.value = 0.13;
        (slot.shadow.material as THREE.MeshBasicMaterial).opacity = 0.42;
      } else if (backdrop === 'neutral') {
        u.uColorMinor.value.set(0xffffff);
        u.uColorMajor.value.set(0xffffff);
        u.uOpacityMinor.value = 0.07;
        u.uOpacityMajor.value = 0.14;
        (slot.shadow.material as THREE.MeshBasicMaterial).opacity = 0.62;
      } else {
        u.uColorMinor.value.set(0xffffff);
        u.uColorMajor.value.set(0xffffff);
        u.uOpacityMinor.value = 0.06;
        u.uOpacityMajor.value = 0.13;
        (slot.shadow.material as THREE.MeshBasicMaterial).opacity = 0.72;
      }
    }
    this.wake(2);
  }

  public setGridVisible(visible: boolean): void {
    this.gridVisible = visible;
    for (const slot of [this.leftSlot, this.rightSlot]) {
      slot.grid.mesh.visible = visible;
      slot.shadow.visible = visible && Boolean(slot.modelRoot);
    }
    this.wake(2);
  }

  public frameModel(): void {
    const paneW = this.compareActive ? Math.floor(this.width / 2) : this.width;
    const aspect = Math.max(paneW / Math.max(this.height, 1), 0.35);
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const hFovRad = 2 * Math.atan(Math.tan(fovRad / 2) * aspect);
    const limitingHalfFov = Math.min(fovRad, hFovRad) / 2;

    const r = this.compareActive
      ? Math.max(this.leftSlot.radius, this.rightSlot.modelRoot ? this.rightSlot.radius : 0.25)
      : this.leftSlot.radius;
    const dist = (r / Math.sin(limitingHalfFov)) * 1.18;

    const dir = new THREE.Vector3(0.68, 0.36, 0.76).normalize();
    this.camera.position.copy(this.leftSlot.center).addScaledVector(dir, dist);
    this.controls.target.copy(this.leftSlot.center);
    this.controls.update();
    this.wake(3);
  }

  public resetCamera(): void {
    this.frameModel();
  }

  public getCameraSnapshot(): CameraSnapshot {
    const r = (n: number) => Math.round(n * 1000) / 1000;
    return {
      position: [r(this.camera.position.x), r(this.camera.position.y), r(this.camera.position.z)],
      target: [r(this.controls.target.x), r(this.controls.target.y), r(this.controls.target.z)],
      shading: this.shadingMode,
    };
  }

  public capturePngDataUrl(): string {
    this.renderFrame();
    return this.canvas.toDataURL('image/png');
  }

  private clearSlot(slot: SceneSlot): void {
    if (slot.mixer) {
      slot.mixer.stopAllAction();
      slot.mixer = null;
    }
    slot.clips = [];
    slot.activeAction = null;
    slot.shadow.visible = false;

    if (slot.wireOverlay) {
      slot.scene.remove(slot.wireOverlay);
      slot.wireOverlay = null;
    }
    if (slot.modelRoot) {
      slot.modelRoot.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const m = obj as THREE.Mesh;
          m.geometry?.dispose();
          const orig = m.userData.__origMaterial;
          const mats = Array.isArray(orig) ? orig : orig ? [orig] : [];
          for (const mat of mats) {
            if (mat && typeof mat.dispose === 'function') mat.dispose();
          }
        }
      });
      slot.scene.remove(slot.modelRoot);
      slot.modelRoot = null;
    }
  }

  public async loadIntoSlot(
    side: 'left' | 'right',
    buffer: ArrayBuffer,
    format: string,
    preserveCamera = false,
  ): Promise<LoadedSceneStats> {
    const slot = side === 'left' ? this.leftSlot : this.rightSlot;
    const savedPos = preserveCamera ? this.camera.position.clone() : null;
    const savedTarget = preserveCamera ? this.controls.target.clone() : null;
    const fmt = format.toLowerCase();

    await new Promise((r) => requestAnimationFrame(r));

    let object: THREE.Object3D;
    let clips: THREE.AnimationClip[] = [];

    if (fmt === 'glb' || fmt === 'gltf') {
      const loader = new GLTFLoader();
      registerCspSafeTextures(loader);
      loader.setMeshoptDecoder(MeshoptDecoder);
      loader.setDRACOLoader(getSharedDraco() as any);
      const gltf = await new Promise<any>((resolve, reject) => {
        loader.parse(buffer, '', resolve, reject);
      });
      object = gltf.scene || gltf.scenes?.[0] || new THREE.Group();
      clips = gltf.animations || [];
    } else if (fmt === 'obj') {
      object = new OBJLoader().parse(new TextDecoder().decode(buffer));
    } else if (fmt === 'ply') {
      const geom = new PLYLoader().parse(buffer);
      geom.computeVertexNormals();
      const hasColors = Boolean(geom.getAttribute('color'));
      object = new THREE.Mesh(
        geom,
        new THREE.MeshStandardMaterial({
          color: hasColors ? 0xffffff : 0xd1d5db,
          vertexColors: hasColors,
          roughness: 0.55,
          metalness: 0.06,
          side: THREE.DoubleSide,
        }),
      );
    } else if (fmt === 'stl') {
      const geom = new STLLoader().parse(buffer);
      geom.computeVertexNormals();
      object = new THREE.Mesh(
        geom,
        new THREE.MeshStandardMaterial({
          color: 0xd1d5db,
          roughness: 0.5,
          metalness: 0.1,
          side: THREE.DoubleSide,
        }),
      );
    } else {
      throw new Error(`Unsupported mesh format: .${fmt}`);
    }

    this.clearSlot(slot);

    const wrapper = new THREE.Group();
    wrapper.add(object);
    wrapper.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(wrapper);
    if (!box.isEmpty()) {
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      const maxDim = Math.max(size.x, size.y, size.z, 1e-6);
      const scale = 2.0 / maxDim;
      object.scale.multiplyScalar(scale);
      object.position.sub(center.multiplyScalar(scale));
      object.position.y += (size.y * scale) / 2.0;
    }

    let triangles = 0;
    let vertices = 0;
    let meshes = 0;
    const isAnimated = clips.length > 0;

    // First pass: count triangles & stash original materials
    wrapper.traverse((obj) => {
      if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        meshes += 1;
        const pos = mesh.geometry.getAttribute('position');
        if (pos) vertices += pos.count;
        if (mesh.geometry.index) {
          triangles += Math.floor(mesh.geometry.index.count / 3);
        } else if (pos) {
          triangles += Math.floor(pos.count / 3);
        }
        mesh.userData.__origMaterial = mesh.material;
      }
    });

    // For very heavy meshes (>60k tris) with KHR_materials_transmission, convert refractive glass
    // ONCE on load into crisp translucent glass (avoids full 2-pass 109k-tri redraw every frame
    // WITHOUT any runtime shader recompilation!).
    if (triangles > 60_000) {
      wrapper.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh) {
          const mats = Array.isArray((obj as THREE.Mesh).material)
            ? ((obj as THREE.Mesh).material as any[])
            : [(obj as THREE.Mesh).material as any];
          for (const mat of mats) {
            if (mat && mat.transmission > 0) {
              mat.transmission = 0;
              mat.transparent = true;
              mat.opacity = 0.28;
              mat.roughness = Math.min(mat.roughness ?? 0.08, 0.12);
              mat.depthWrite = false;
              mat.needsUpdate = true;
            }
          }
        }
      });
    }

    // Freeze static transform matrices so Three.js skips 70+ matrix multiplications per frame
    wrapper.updateMatrixWorld(true);
    if (!isAnimated) {
      wrapper.traverse((obj) => {
        obj.matrixAutoUpdate = false;
      });
    }

    slot.modelRoot = wrapper;
    slot.scene.add(wrapper);
    this.applyShadingToSlot(slot, this.shadingMode);

    const fitted = new THREE.Box3().setFromObject(wrapper);
    const sphere = new THREE.Sphere();
    fitted.getBoundingSphere(sphere);
    slot.center.copy(sphere.center);
    slot.radius = Math.max(sphere.radius, 0.25);

    const fSize = new THREE.Vector3();
    fitted.getSize(fSize);
    const shadowSpan = Math.max(fSize.x, fSize.z, 0.8) * 1.45;
    slot.shadow.scale.set(shadowSpan / 2.6, 1, shadowSpan / 2.6);
    slot.shadow.visible = this.gridVisible;

    slot.clips = clips;
    if (side === 'left' && clips.length > 0) {
      slot.mixer = new THREE.AnimationMixer(object);
      this.selectAnimation(0, true);
    }

    if (savedPos && savedTarget) {
      this.camera.position.copy(savedPos);
      this.controls.target.copy(savedTarget);
      this.controls.update();
      this.wake(3);
    } else if (side === 'left' || !this.leftSlot.modelRoot) {
      this.frameModel();
    } else {
      this.wake(3);
    }

    return {
      triangles,
      vertices,
      meshes,
      animations: clips.map((c, i) => c.name || `Clip ${i + 1}`),
    };
  }

  private applyShadingToSlot(slot: SceneSlot, mode: ShadingMode): void {
    if (!slot.modelRoot) return;
    if (slot.wireOverlay) {
      slot.scene.remove(slot.wireOverlay);
      slot.wireOverlay = null;
    }
    const overlay = mode === 'wire' ? new THREE.Group() : null;
    slot.modelRoot.updateMatrixWorld(true);
    slot.modelRoot.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      if (mode === 'pbr') mesh.material = mesh.userData.__origMaterial;
      else if (mode === 'clay') mesh.material = this.clayMat;
      else if (mode === 'normal') mesh.material = this.normalMat;
      else if (mode === 'uv') mesh.material = this.uvMat;
      else if (mode === 'wire') {
        mesh.material = this.wireBaseMat;
        if (overlay) {
          const wMesh = new THREE.Mesh(mesh.geometry, this.wireLineMat);
          wMesh.matrixAutoUpdate = false;
          wMesh.matrix.copy(mesh.matrixWorld);
          overlay.add(wMesh);
        }
      }
    });
    if (overlay) {
      slot.wireOverlay = overlay;
      slot.scene.add(overlay);
    }
  }

  public applyShading(mode: ShadingMode): void {
    this.shadingMode = mode;
    this.applyShadingToSlot(this.leftSlot, mode);
    if (this.compareActive) this.applyShadingToSlot(this.rightSlot, mode);
    this.wake(2);
  }

  public selectAnimation(index: number, play = true): void {
    const slot = this.leftSlot;
    if (!slot.mixer || index < 0 || index >= slot.clips.length) return;
    slot.mixer.stopAllAction();
    slot.activeAction = slot.mixer.clipAction(slot.clips[index]);
    slot.activeAction.reset().play();
    this.animPlaying = play;
    slot.activeAction.paused = !play;
    this.wake(4);
  }

  public toggleAnimation(): boolean {
    const act = this.leftSlot.activeAction;
    if (!act) return false;
    this.animPlaying = !this.animPlaying;
    act.paused = !this.animPlaying;
    if (this.animPlaying) this.wake(4);
    return this.animPlaying;
  }

  public scrubAnimation(fraction: number): void {
    const slot = this.leftSlot;
    if (!slot.activeAction || !slot.mixer) return;
    const dur = slot.activeAction.getClip().duration || 1;
    this.animPlaying = false;
    slot.activeAction.paused = true;
    slot.activeAction.time = Math.max(0, Math.min(1, fraction)) * dur;
    slot.mixer.update(0);
    this.wake(2);
  }

  public dispose(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearSlot(this.leftSlot);
    this.clearSlot(this.rightSlot);
    this.envRT.dispose();
    this.pmrem.dispose();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
