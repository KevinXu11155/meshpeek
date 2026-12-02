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

function createUvCheckerTexture(): THREE.CanvasTexture {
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
      const label = `${String.fromCharCode(65 + x)}${y + 1}`;
      ctx.fillText(label, x * step + step / 2, y * step + step / 2);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.anisotropy = 8;
  return tex;
}

export class MeshViewport {
  public readonly canvas: HTMLCanvasElement;
  public readonly renderer: THREE.WebGLRenderer;
  public readonly scene: THREE.Scene;
  public readonly camera: THREE.PerspectiveCamera;
  public readonly controls: OrbitControls;

  private readonly pmrem: THREE.PMREMGenerator;
  private readonly envRT: THREE.WebGLRenderTarget;
  private readonly grid: THREE.GridHelper;
  private readonly axes: THREE.AxesHelper;
  private readonly clock = new THREE.Clock();

  private readonly clayMat = new THREE.MeshStandardMaterial({
    color: 0xd8dce6,
    roughness: 0.58,
    metalness: 0.06,
    side: THREE.DoubleSide,
  });
  private readonly normalMat = new THREE.MeshNormalMaterial({
    side: THREE.DoubleSide,
  });
  private readonly wireBaseMat = new THREE.MeshStandardMaterial({
    color: 0x161b26,
    roughness: 0.85,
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
    opacity: 0.85,
  });
  private readonly uvMat = new THREE.MeshStandardMaterial({
    map: createUvCheckerTexture(),
    roughness: 0.65,
    metalness: 0.05,
    side: THREE.DoubleSide,
  });

  private modelRoot: THREE.Group | null = null;
  private wireOverlayGroup: THREE.Group | null = null;
  private mixer: THREE.AnimationMixer | null = null;
  private clips: THREE.AnimationClip[] = [];
  private activeAction: THREE.AnimationAction | null = null;
  private animPlaying = true;
  private shadingMode: ShadingMode = 'pbr';
  private rafId = 0;
  private resizeObserver: ResizeObserver;
  private dracoLoader: any = null;
  private onAnimTickCb: ((progress: number) => void) | null = null;

  constructor(canvas: HTMLCanvasElement, dracoLoader?: any) {
    this.canvas = canvas;
    this.dracoLoader = dracoLoader || new InThreadDracoLoader();

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      antialias: true,
      alpha: true,
      preserveDrawingBuffer: true,
      powerPreference: 'high-performance',
    });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.08;

    this.scene = new THREE.Scene();

    // Procedural Studio IBL (zero external network fetches, CSP safe!)
    this.pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envRT = this.pmrem.fromScene(new RoomEnvironment(), 0.04);
    this.scene.environment = this.envRT.texture;

    const keyLight = new THREE.DirectionalLight(0xffffff, 1.35);
    keyLight.position.set(4, 7, 5);
    this.scene.add(keyLight);

    const rimLight = new THREE.DirectionalLight(0xc7dcff, 0.55);
    rimLight.position.set(-5, 4, -5);
    this.scene.add(rimLight);

    const hemi = new THREE.HemisphereLight(0xf3f6ff, 0x262a35, 0.35);
    this.scene.add(hemi);

    this.grid = new THREE.GridHelper(6, 24, 0x4b5563, 0x2a303f);
    (this.grid.material as THREE.Material).transparent = true;
    (this.grid.material as THREE.Material).opacity = 0.55;
    this.scene.add(this.grid);

    this.axes = new THREE.AxesHelper(0.75);
    this.axes.position.set(0, 0.002, 0);
    this.scene.add(this.axes);

    this.camera = new THREE.PerspectiveCamera(42, 1, 0.01, 200);
    this.camera.position.set(2.4, 1.8, 2.8);

    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.07;
    this.controls.target.set(0, 0.7, 0);
    this.controls.maxDistance = 40;
    this.controls.minDistance = 0.08;

    this.resizeObserver = new ResizeObserver(() => this.resize());
    if (canvas.parentElement) {
      this.resizeObserver.observe(canvas.parentElement);
    }
    this.resize();
    this.startLoop();
  }

  public setOnAnimTick(cb: (progress: number) => void): void {
    this.onAnimTickCb = cb;
  }

  public resize(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    const w = Math.max(1, parent.clientWidth);
    const h = Math.max(1, parent.clientHeight);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(w, h, false);
  }

  public setGridVisible(visible: boolean): void {
    this.grid.visible = visible;
    this.axes.visible = visible;
  }

  public resetCamera(): void {
    this.camera.position.set(2.35, 1.65, 2.65);
    this.controls.target.set(0, 0.65, 0);
    this.controls.update();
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
  }

  public async loadFromArrayBuffer(
    buffer: ArrayBuffer,
    format: string,
    preserveCamera = false,
  ): Promise<LoadedSceneStats> {
    const savedCam = preserveCamera ? this.getCameraState() : null;
    const fmt = format.toLowerCase();

    let object: THREE.Object3D;
    let clips: THREE.AnimationClip[] = [];

    if (fmt === 'glb' || fmt === 'gltf') {
      const loader = new GLTFLoader();
      loader.setMeshoptDecoder(MeshoptDecoder);
      if (this.dracoLoader) {
        loader.setDRACOLoader(this.dracoLoader);
      }
      const gltf = await new Promise<any>((resolve, reject) => {
        loader.parse(buffer, '', resolve, reject);
      });
      object = gltf.scene || gltf.scenes?.[0] || new THREE.Group();
      clips = gltf.animations || [];
    } else if (fmt === 'obj') {
      const text = new TextDecoder().decode(buffer);
      const loader = new OBJLoader();
      object = loader.parse(text);
    } else if (fmt === 'ply') {
      const loader = new PLYLoader();
      const geom = loader.parse(buffer);
      geom.computeVertexNormals();
      const hasColors = Boolean(geom.getAttribute('color'));
      const mat = new THREE.MeshStandardMaterial({
        color: hasColors ? 0xffffff : 0xcad3e3,
        vertexColors: hasColors,
        roughness: 0.55,
        metalness: 0.08,
        side: THREE.DoubleSide,
      });
      object = new THREE.Mesh(geom, mat);
    } else if (fmt === 'stl') {
      const loader = new STLLoader();
      const geom = loader.parse(buffer);
      geom.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({
        color: 0xcad3e3,
        roughness: 0.52,
        metalness: 0.12,
        side: THREE.DoubleSide,
      });
      object = new THREE.Mesh(geom, mat);
    } else {
      throw new Error(`Unsupported mesh format: .${fmt}`);
    }

    this.clearModel();

    // Normalize bounding box to sit cleanly on y=0 with max extent = 2.0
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

    this.modelRoot = wrapper;
    this.scene.add(wrapper);
    this.applyShading(this.shadingMode);

    // Setup animations if present
    this.clips = clips;
    if (clips.length > 0) {
      this.mixer = new THREE.AnimationMixer(object);
      this.selectAnimation(0, true);
    }

    if (savedCam) {
      this.setCameraState(savedCam.pos, savedCam.target);
    } else {
      const fittedBox = new THREE.Box3().setFromObject(wrapper);
      const c = new THREE.Vector3();
      fittedBox.getCenter(c);
      this.camera.position.set(c.x + 2.35, c.y + 1.1, c.z + 2.55);
      this.controls.target.copy(c);
      this.controls.update();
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
  }

  public selectAnimation(index: number, play = true): void {
    if (!this.mixer || index < 0 || index >= this.clips.length) return;
    this.mixer.stopAllAction();
    this.activeAction = this.mixer.clipAction(this.clips[index]);
    this.activeAction.reset().play();
    this.animPlaying = play;
    this.activeAction.paused = !play;
  }

  public toggleAnimation(): boolean {
    if (!this.activeAction) return false;
    this.animPlaying = !this.animPlaying;
    this.activeAction.paused = !this.animPlaying;
    return this.animPlaying;
  }

  public scrubAnimation(fraction: number): void {
    if (!this.activeAction || !this.mixer) return;
    const dur = this.activeAction.getClip().duration || 1;
    this.animPlaying = false;
    this.activeAction.paused = true;
    this.activeAction.time = Math.max(0, Math.min(1, fraction)) * dur;
    this.mixer.update(0);
  }

  private startLoop(): void {
    const tick = () => {
      this.rafId = requestAnimationFrame(tick);
      const dt = Math.min(this.clock.getDelta(), 0.1);
      if (this.mixer && this.activeAction && this.animPlaying) {
        this.mixer.update(dt);
        const dur = this.activeAction.getClip().duration || 1;
        this.onAnimTickCb?.((this.activeAction.time % dur) / dur);
      }
      this.controls.update();
      this.renderer.render(this.scene, this.camera);
    };
    tick();
  }

  public dispose(): void {
    cancelAnimationFrame(this.rafId);
    this.resizeObserver.disconnect();
    this.clearModel();
    this.envRT.dispose();
    this.pmrem.dispose();
    this.controls.dispose();
    this.renderer.dispose();
  }
}
