/**
 * CSP-safe, zero-Worker, zero-WASM in-thread Draco decoder shim for Three.js GLTFLoader.
 * Runs cleanly inside strict `default-src 'none'` MCP App iframes where Web Workers
 * and `wasm-unsafe-eval` may be blocked.
 */
import * as THREE from 'three';
// @ts-ignore UMD pure-JS Draco decoder bundled by Three.js
import DracoDecoderModule from 'three/examples/jsm/libs/draco/gltf/draco_decoder.js';

type TypedArrayCtor =
  | Float32ArrayConstructor
  | Int8ArrayConstructor
  | Int16ArrayConstructor
  | Int32ArrayConstructor
  | Uint8ArrayConstructor
  | Uint16ArrayConstructor
  | Uint32ArrayConstructor;

const TYPE_MAP: Record<string, TypedArrayCtor> = {
  Float32Array,
  Int8Array,
  Int16Array,
  Int32Array,
  Uint8Array,
  Uint16Array,
  Uint32Array,
};

export class InThreadDracoLoader {
  private modulePromise: Promise<any> | null = null;

  public preload(): this {
    this.ensureModule();
    return this;
  }

  private ensureModule(): Promise<any> {
    if (!this.modulePromise) {
      this.modulePromise = new Promise((resolve) => {
        const factory =
          typeof DracoDecoderModule === 'function'
            ? DracoDecoderModule
            : (DracoDecoderModule as any)?.default;
        const maybePromise = factory({
          onModuleLoaded: (draco: any) => resolve(draco),
        });
        if (maybePromise && typeof maybePromise.then === 'function') {
          maybePromise.then(resolve);
        }
      });
    }
    return this.modulePromise;
  }

  public decodeDracoFile(
    buffer: ArrayBuffer,
    onLoad: (geometry: THREE.BufferGeometry) => void,
    attributeIDs: Record<string, number>,
    attributeTypes: Record<string, string>,
    _vertexColorSpace?: any,
    onError?: (err: unknown) => void,
  ): void {
    this.ensureModule()
      .then((draco) => {
        const decoder = new draco.Decoder();
        const decoderBuffer = new draco.DecoderBuffer();
        const rawBytes = new Int8Array(buffer);
        decoderBuffer.Init(rawBytes, rawBytes.byteLength);

        try {
          const geomType = decoder.GetEncodedGeometryType(decoderBuffer);
          let dracoGeom: any;
          let status: any;

          if (geomType === draco.TRIANGULAR_MESH) {
            dracoGeom = new draco.Mesh();
            status = decoder.DecodeBufferToMesh(decoderBuffer, dracoGeom);
          } else if (geomType === draco.POINT_CLOUD) {
            dracoGeom = new draco.PointCloud();
            status = decoder.DecodeBufferToPointCloud(decoderBuffer, dracoGeom);
          } else {
            throw new Error('Unknown Draco geometry type.');
          }

          if (!status.ok() || dracoGeom.ptr === 0) {
            throw new Error(`Draco decoding failed: ${status.error_msg()}`);
          }

          const geometry = new THREE.BufferGeometry();
          const numPoints = dracoGeom.num_points();

          // Decode indices for triangular meshes
          if (geomType === draco.TRIANGULAR_MESH) {
            const numFaces = dracoGeom.num_faces();
            const numIndices = numFaces * 3;
            const byteLen = numIndices * 4;
            const ptr = draco._malloc(byteLen);
            try {
              decoder.GetTrianglesUInt32Array(dracoGeom, byteLen, ptr);
              const idx = new Uint32Array(draco.HEAPF32.buffer, ptr, numIndices).slice();
              geometry.setIndex(new THREE.BufferAttribute(idx, 1));
            } finally {
              draco._free(ptr);
            }
          }

          // Decode requested attributes
          for (const attrName of Object.keys(attributeIDs)) {
            const uniqueId = attributeIDs[attrName];
            const attr = decoder.GetAttributeByUniqueId(dracoGeom, uniqueId);
            if (!attr || attr.ptr === 0) continue;

            const numComponents = attr.num_components();
            const numValues = numPoints * numComponents;
            const typeName = attributeTypes[attrName] || 'Float32Array';
            const Ctor = TYPE_MAP[typeName] || Float32Array;
            const byteLen = numValues * Ctor.BYTES_PER_ELEMENT;
            const ptr = draco._malloc(byteLen);
            try {
              const dataType = this.getDracoDataType(draco, typeName);
              decoder.GetAttributeDataArrayForAllPoints(dracoGeom, attr, dataType, byteLen, ptr);
              const arr = new Ctor(draco.HEAPF32.buffer, ptr, numValues).slice();
              geometry.setAttribute(attrName, new THREE.BufferAttribute(arr, numComponents));
            } finally {
              draco._free(ptr);
            }
          }

          draco.destroy(dracoGeom);
          onLoad(geometry);
        } finally {
          draco.destroy(decoderBuffer);
          draco.destroy(decoder);
        }
      })
      .catch((err) => {
        if (onError) onError(err);
        else console.error(err);
      });
  }

  private getDracoDataType(draco: any, typeName: string): number {
    switch (typeName) {
      case 'Float32Array':
        return draco.DT_FLOAT32;
      case 'Int8Array':
        return draco.DT_INT8;
      case 'Int16Array':
        return draco.DT_INT16;
      case 'Int32Array':
        return draco.DT_INT32;
      case 'Uint8Array':
        return draco.DT_UINT8;
      case 'Uint16Array':
        return draco.DT_UINT16;
      case 'Uint32Array':
        return draco.DT_UINT32;
      default:
        return draco.DT_FLOAT32;
    }
  }
}
