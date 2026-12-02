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

// Share a single Draco decoder instance across viewports (never init Emscripten twice!)
let sharedDraco: InThreadDracoLoader | null = null;
function getSharedDraco(): InThreadDracoLoader {
  if (!sharedDraco) {
    sharedDraco = new InThreadDracoLoader();
  }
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
 *
 * Three.js's default ImageBitmapLoader calls `fetch('blob:...')`, which is silently
 * blocked inside MCP App sandbox iframes (`Content-Security-Policy: default-src 'none'`),
 * causing all embedded textures (baseColor, normal, emissive, ORM) to return null!
 *
 * This plugin decodes embedded bufferView Blobs directly via `createImageBitmap(blob)`
 * (or `<img src="blob:...">` fallback) with ZERO `fetch()` calls.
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
  tex.anisotropy = 4;
  sharedUvTex = tex;
  return tex;
}

/** Smooth anti-aliased radial-fading studio ground grid (Spline / Blender style). */
function createRadialStudioGrid(): { mesh: THREE.Mesh; material: THREE.ShaderMaterial } {
  const geom = new THREE.PlaneGeometry(10, 10, 1, 1);
  geom.rotateX(-Math.PI / 2);
  const material = new THREE.ShaderMaterial({
    transparent: true,
    depthWrite: false,
    uniforms: {
      uColorMinor: { value: new THREE.Color(0xffffff) },
      uColorMajor: { value: new THREE.Color(0xffffff) },
      uOpacityMinor: { value: 0.08 },
      uOpacityMajor: { value: 0.16 },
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
        float line = min(grid.x, grid.y);
        return 1.0 - min(line, 1.0);
      }

      void main() {
        float dist = length(vWorldPos.xz);
        float fade = 1.0 - smoothstep(1.3, 4.2, dist);
        if (fade <= 0.001) discard;

        float minor = gridLine(vWorldPos.xz, 0.25);
        float major = gridLine(vWorldPos.xz, 1.0);

        float alpha = max(minor * uOpacityMinor, major * uOpacityMajor) * fade;
        vec3 col = mix(uColorMinor, uColorMajor, major);
        gl_FragColor = vec4(col, alpha);
      }
    `,
  });
  const mesh = new THREE.Mesh(geom, material);
  mesh.position.y = -0.001;
  mesh.renderOrder = -2;
  return { mesh, material };
}

/** Soft procedural contact shadow grounding the model on the studio floor. */
function createContactShadow(): THREE.Mesh {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d')!;
  const grad = ctx.createRadialGradient(size / 2, size / 2, 8, size / 2, size / 2, size / 2);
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
    opacity: 0.75,
  });
  const mesh = new THREE.Mesh(geom, mat);
  mesh.position.y = 0.0005;
  mesh.renderOrder = -1;
  mesh.visible = false;
  return mesh;
}

export class MeshViewport {
  public readonly canvas: HTMLCanvasElement;
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly controls: OrbitControls;

  private readonly pmrem: THREE.PMREMGenerator;
  private readonly envRT: THREE.WebGLRenderTarget;
  private readonly studioGrid: { mesh: THREE.Mesh; material: THREE.ShaderMaterial };
  private readonly contactShadow: THREE.Mesh;
  private readonly clock = new THREE.Clock();

  private readonly clayMat = new THREE.MeshStandardMaterial({
    color: 0xdadce2,
    roughness: 0.56,
    metalness: 0.04,
    side: THREE.DoubleSide,
  });
  private readonly normalMat = new THREE.MeshNormalMaterial({
    side: THREE.DoubleSide,
  });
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

  private modelRoot: THREE.Group | null = null;
  private modelRadius = 1.15;
  private modelCenter = new THREE.Vector3(0, 0.55, 0);
  private wireOverlayGroup: THREE.Group | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;
  private animPlaying = true;
  private shadingMode: ShadingMode = 'pbr';

  // On-demand RAF render scheduling (0% idle GPU, never renders synchronously in pointermove!)
  private rafId = 0;
  private activeFrames = 0;
  private isPointerDown = false;
  private transmissiveMats: Array<{ mat: any; origTransmission: number; origTransparent: boolean; origOpacity: number }> = [];
  private settleTimer: number | null = null;
  private resizeObserver: ResizeObserver;
  private onAnimTickCb: ((progress: number) => void) | null = null;

  constructor(canvas: HTMLCanvasElement, maxDpr = 1.25) {
    this.canvas = canvas;

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: false,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Khronos PBR Neutral tone mapping preserves true red/green/velvet hues without ACES orange shift
    this.renderer.toneMapping = THREE.NeutralToneMapping;
    this.renderer.toneMappingExposure = 1.0;
    this.renderer.transmissionResolutionScale = 0.25;

    this.scene = new THREE.Scene();

    // Procedural Studio IBL (Khronos-accurate lighting without double-exposure washout)
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envRT = this.pmrem.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRT.texture;
    this.scene.environmentIntensity = 0.92;

    const keyLight = new THREE.DirectionalLight(0xffffff, 0.35);
    keyLight.position.set(4.5, 7.5, 5.5);
    this.scene.add(keyLight);

    this.studioGrid = createRadialStudioGrid();
    this.scene.add(this.studioGrid.mesh);

    this.contactShadow = createContactShadow();
    this.scene.add(this.contactShadow);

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
      this.setDragMode(true);
      this.wake(12);
    });
    this.controls.addEventListener('end', () => {
      this.isPointerDown = false;
      this.wake(18);
      if (this.settleTimer) window.clearTimeout(this.settleTimer);
      this.settleTimer = window.setTimeout(() => {
        this.setDragMode(false);
        this.wake(2);
      }, 140);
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

  /** Disable heavy 2-pass transmission rendering while actively dragging for locked 60 FPS. */
  public setDragMode(dragging: boolean): void {
    for (const entry of this.transmissiveMats) {
      if (dragging) {
        entry.mat.transmission = 0;
        entry.mat.transparent = true;
        entry.mat.opacity = 0.28;
      } else {
        entry.mat.transmission = entry.origTransmission;
        entry.mat.transparent = entry.origTransparent;
        entry.mat.opacity = entry.origOpacity;
      }
    }
  }

  /** Sync camera pose from another viewport via RAF (NEVER blocks pointermove synchronously!). */
  public syncCameraFrom(other: MeshViewport, dragging: boolean): void {
    this.setDragMode(dragging);
    this.camera.position.copy(other.camera.position);
    this.camera.quaternion.copy(other.camera.quaternion);
    this.controls.target.copy(other.controls.target);
    this.wake(2);
  }

  public setMaxDpr(maxDpr: number): void {
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, maxDpr));
    this.resize();
  }

  /** Wake the on-demand render loop for `frames` frames (or continuously while animating). */
  public wake(frames = 8): void {
    this.activeFrames = Math.max(this.activeFrames, frames);
    if (!this.rafId) {
      this.clock.getDelta();
      this.rafId = requestAnimationFrame(() => this.tick());
    }
  }

  private tick(): void {
    this.rafId = 0;
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const hasAnim = Boolean(this.mixer && this.activeAction && this.animPlaying);
    if (hasAnim && this.mixer && this.activeAction) {
      this.mixer.update(dt);
      const dur = this.activeAction.getClip().duration || 1;
      this.onAnimTickCb?.((this.activeAction.time % dur) / dur);
    }

    this.controls.update();
    this.renderer.render(this.scene, this.camera);

    if (this.activeFrames > 0) this.activeFrames--;
    if (hasAnim || this.isPointerDown || this.activeFrames > 0) {
      this.rafId = requestAnimationFrame(() => this.tick());
    }
  }

  public setOnAnimTick(cb: (progress: number) => void): void {
    this.onAnimTickCb = cb;
  }

  public setBackdrop(backdrop: StudioBackdrop): void {
    const u = this.studioGrid.material.uniforms;
    if (backdrop === 'gallery') {
      u.uColorMinor.value.set(0x0f172a);
      u.uColorMajor.value.set(0x0f172a);
      u.uOpacityMinor.value = 0.06;
      u.uOpacityMajor.value = 0.13;
      (this.contactShadow.material as THREE.MeshBasicMaterial).opacity = 0.45;
    } else if (backdrop === 'neutral') {
      u.uColorMinor.value.set(0xffffff);
      u.uColorMajor.value.set(0xffffff);
      u.uOpacityMinor.value = 0.07;
      u.uOpacityMajor.value = 0.15;
      (this.contactShadow.material as THREE.MeshBasicMaterial).opacity = 0.65;
    } else {
      u.uColorMinor.value.set(0xffffff);
      u.uColorMajor.value.set(0xffffff);
      u.uOpacityMinor.value = 0.06;
      u.uOpacityMajor.value = 0.13;
      (this.contactShadow.material as THREE.MeshBasicMaterial).opacity = 0.78;
    }
    this.wake(2);
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const w = Math.max(1, parent.clientWidth);
    const h = Math.max(1, parent.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
    this.wake(2);
  }

  public setGridVisible(visible: boolean): void {
    this.studioGrid.mesh.visible = visible;
    this.contactShadow.visible = visible && Boolean(this.modelRoot);
    this.wake(2);
  }

  public frameModel(): void {
    const fovRad = THREE.MathUtils.degToRad(this.camera.fov);
    const aspect = Math.max(this.camera.aspect, 0.35);
    const hFovRad = 2 * Math.atan(Math.tan(fovRad / 2) * aspect);
    const limitingHalfFov = Math.min(fovRad, hFovRad) / 2;
    const dist = (this.modelRadius / Math.sin(limitingHalfFov)) * 1.18;

    const dir = new THREE.Vector3(0.68, 0.36, 0.76).normalize();
    this.camera.position.copy(this.modelCenter).addScaledVector(dir, dist);
    this.controls.target.copy(this.modelCenter);
    this.controls.update();
    this.wake(4);
  }

  public resetCamera(): void {
    this.frameModel();
  }

  public getCameraState(): { pos: THREE.Vector3; target: THREE.Vector3 } {
    return {
      pos: this.camera.position.clone(),
      target: this.controls.target.clone(),
    };
  }

  public setCameraState(pos: THREE.Vector3, target: THREE.Vector3): void {
    this.camera.position.copy(pos);
    this.controls.target.copy(target);
    this.controls.update();
    this.wake(2);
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
    this.renderer.render(this.scene, this.camera);
    return this.canvas.toDataURL('image/png');
  }

  public clearModel(): void {
    if (this.mixer) {
      this.mixer.stopAllAction();
      this.mixer = null;
    }
    this.clips = [];
    this.activeAction = null;
    this.contactShadow.visible = false;

    if (this.wireOverlayGroup) {
      this.scene.remove(this.wireOverlayGroup);
      this.wireOverlayGroup = null;
    }
    if (this.modelRoot) {
      this.modelRoot.traverse((obj) => {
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
      this.scene.remove(this.modelRoot);
      this.modelRoot = null;
    }
    this.wake(2);
  }

  public async loadFromArrayBuffer(
    buffer: ArrayBuffer,
    format: string,
    preserveCamera = false,
  ): Promise<LoadedSceneStats> {
    const savedCam = preserveCamera ? this.getCameraState() : null;
    const fmt = format.toLowerCase();

    // Yield 1 paint frame so progress pill stays animated before synchronous parse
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
      const text = new TextDecoder().decode(buffer);
      object = new OBJLoader().parse(text);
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

    this.clearModel();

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
    this.transmissiveMats = [];
    const seenTrans = new Set<any>();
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
        const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
        for (const mat of mats) {
          if (mat && (mat as any).transmission > 0 && !seenTrans.has(mat)) {
            seenTrans.add(mat);
            this.transmissiveMats.push({
              mat,
              origTransmission: (mat as any).transmission,
              origTransparent: Boolean(mat.transparent),
              origOpacity: mat.opacity,
            });
          }
        }
      }
    });

    this.modelRoot = wrapper;
    this.scene.add(wrapper);
    this.applyShading(this.shadingMode);

    // Compute exact bounding sphere for aspect-aware camera framing + contact shadow scaling
    const fitted = new THREE.Box3().setFromObject(wrapper);
    const sphere = new THREE.Sphere();
    fitted.getBoundingSphere(sphere);
    this.modelCenter.copy(sphere.center);
    this.modelRadius = Math.max(sphere.radius, 0.25);

    const fSize = new THREE.Vector3();
    fitted.getSize(fSize);
    const shadowSpan = Math.max(fSize.x, fSize.z, 0.8) * 1.45;
    this.contactShadow.scale.set(shadowSpan / 2.6, 1, shadowSpan / 2.6);
    this.contactShadow.visible = this.studioGrid.mesh.visible;

    // Setup animations if present
    this.clips = clips;
    if (clips.length > 0) {
      this.mixer = new THREE.AnimationMixer(object);
      this.selectAnimation(0, true);
    }

    if (savedCam) {
      this.setCameraState(savedCam.pos, savedCam.target);
    } else {
      this.frameModel();
    }

    return {
      triangles,
      vertices,
      meshes,
      animations: clips.map((c, i) => c.name || `Clip ${i + 1}`),
    };
  }

  public applyShading(mode: ShadingMode): void {
    this.shadingMode = mode;
    if (!this.modelRoot) return;

    if (this.wireOverlayGroup) {
      this.scene.remove(this.wireOverlayGroup);
      this.wireOverlayGroup = null;
    }

    const overlay = mode === 'wire' ? new THREE.Group() : null;
    this.modelRoot.updateMatrixWorld(true);

    this.modelRoot.traverse((obj) => {
      if (!(obj as THREE.Mesh).isMesh) return;
      const mesh = obj as THREE.Mesh;
      if (mode === 'pbr') {
        mesh.material = mesh.userData.__origMaterial;
      } else if (mode === 'clay') {
        mesh.material = this.clayMat;
      } else if (mode === 'normal') {
        mesh.material = this.normalMat;
      } else if (mode === 'uv') {
        mesh.material = this.uvMat;
      } else if (mode === 'wire') {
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
      this.wireOverlayGroup = overlay;
      this.scene.add(overlay);
    }
    this.wake(3);
  }

  public selectAnimation(index: number, play = true): void {
    if (!this.mixer || index < 0 || index >= this.clips.length) return;
    this.mixer.stopAllAction();
    this.activeAction = this.mixer.clipAction(this.clips[index]);
    this.activeAction.reset().play();
    this.animPlaying = play;
    this.activeAction.paused = !play;
    this.wake(4);
  }

  public toggleAnimation(): boolean {
    if (!this.activeAction) return false;
    this.animPlaying = !this.animPlaying;
    this.activeAction.paused = !this.animPlaying;
    if (this.animPlaying) this.wake(4);
    return this.animPlaying;
  }

  public scrubAnimation(fraction: number): void {
    if (!this.activeAction || !this.mixer) return;
    const dur = this.activeAction.getClip().duration || 1;
    this.animPlaying = false;
    this.activeAction.paused = true;
    this.activeAction.time = Math.max(0, Math.min(1, fraction)) * dur;
    this.mixer.update(0);
    this.wake(2);
  }

  public dispose(): void {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearModel();
    this.envRT.dispose();
    this.pmrem.dispose();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
