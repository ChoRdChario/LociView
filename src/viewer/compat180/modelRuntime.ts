import { closeBitmapOnce, releaseOwnedModel, releaseOwnedMaterials, releaseOwnedResources, rememberModelOwner } from './resources';
// Frozen 0.180 read implementation from80bc067. Private to proof.ts; never return these objects to a viewer.

import * as THREE from 'three-compat-180';
import { GLTFLoader } from 'three-compat-180/addons/loaders/GLTFLoader.js';
import { MTLLoader } from 'three-compat-180/addons/loaders/MTLLoader.js';
import { OBJLoader } from 'three-compat-180/addons/loaders/OBJLoader.js';
import { PLYLoader } from 'three-compat-180/addons/loaders/PLYLoader.js';
import { STLLoader } from 'three-compat-180/addons/loaders/STLLoader.js';
import { trackGltfImages, trackMtlTextures } from './sceneProof';
import { fitRasterWithinMaxEdge, rasterDimensions } from '../rasterDimensions';
import type { RasterResources } from '../rasterResources';
import { createRasterLoadScope } from '../rasterLoadScope';
import { decodeNativeJpegFrame } from '../nativeJpegFrame';

export type ModelFormat = 'glb' | 'gltf' | 'obj' | 'stl' | 'ply';

const decoder = new TextDecoder();

/** 拡張子 + マジックバイトでフォーマット判定 */
export function detectFormat(fileName: string, bytes: Uint8Array): ModelFormat | null {
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  if (bytes.length >= 4 && decoder.decode(bytes.subarray(0, 4)) === 'glTF') return 'glb';
  if (
    bytes.length >= 4 && bytes[0] === 0x70 && bytes[1] === 0x6c && bytes[2] === 0x79 &&
    (bytes[3] === 0x0a || bytes[3] === 0x0d)
  ) return 'ply';
  if (ext === 'glb') return 'glb';
  if (ext === 'gltf') return 'gltf';
  if (ext === 'obj') return 'obj';
  if (ext === 'stl') return 'stl';
  if (ext === 'ply') return 'ply';
  return null;
}

export interface LoadDeps {
  readonly rasterResources?: RasterResources;
  signal?: AbortSignal;
  /** OBJの.mtlテキスト（ZIP内の随伴ファイル解決。無ければ既定マテリアル） */
  mtlText?: string;
  /** GLB/GLTFの画像処理方針。未指定時はThree.js標準のfull-resolution decode。 */
  gltfTextures?: GltfTexturePolicy;
}

export type GltfTexturePolicy =
  | { readonly kind: 'skip' }
  | { readonly kind: 'max-edge'; readonly maxEdge: number };

export interface ProofImageShape {
  readonly width: number;
  readonly height: number;
}

export async function loadProofRoot(
  format: ModelFormat,
  bytes: Uint8Array,
  deps: LoadDeps = {},
  reviewTextureFrames = false,
  proofImages?: readonly ProofImageShape[],
): Promise<THREE.Object3D> {
  if (THREE.REVISION !== '180' || !THREE.ColorManagement.enabled || THREE.ColorManagement.workingColorSpace !== THREE.LinearSRGBColorSpace) throw Error('旧モデルの検証環境を確認できません。');
  const warnings: string[] = [];
  let root: THREE.Object3D;

  switch (format) {
    case 'glb':
    case 'gltf': {
      root = await loadGltf(bytes, warnings, deps.gltfTextures, deps.rasterResources, deps.signal, reviewTextureFrames, proofImages);
      break;
    }
    case 'obj': {
      root = await loadObj(bytes, deps, warnings);
      break;
    }
    case 'stl': {
      root = loadStl(bytes);
      break;
    }
    case 'ply': {
      root = loadPly(bytes);
      break;
    }
  }

  try {
    if (!(root instanceof THREE.Object3D)) throw Error('旧loaderの構築環境を確認できません。');
    root.traverse(node => {
      if (!(node instanceof THREE.Object3D) || !(node.matrix instanceof THREE.Matrix4)) throw Error('旧nodeの構築環境を確認できません。');
      const shaped = node as THREE.Object3D & {isMesh?:boolean;isPoints?:boolean;isLine?:boolean};
      if (!(shaped.isMesh||shaped.isPoints||shaped.isLine)) return;
      if (!(node instanceof THREE.Mesh || node instanceof THREE.Points || node instanceof THREE.Line)) throw Error('旧面の構築環境を確認できません。');
      if (!(node.geometry instanceof THREE.BufferGeometry)) throw Error('旧geometryの構築環境を確認できません。');
      for (const attr of [node.geometry.index,...Object.values(node.geometry.attributes),...Object.values(node.geometry.morphAttributes).flat()])
        if (attr && !(attr instanceof THREE.BufferAttribute || attr instanceof THREE.InterleavedBufferAttribute)) throw Error('旧属性の構築環境を確認できません。');
      for (const material of Array.isArray(node.material)?node.material:[node.material]) {
        if (!(material instanceof THREE.Material)) throw Error('旧材質の構築環境を確認できません。');
        const seen=new Set<object>();
        const check=(v:unknown):void=>{if(!v||typeof v!=='object'||seen.has(v))return;seen.add(v);
          if('isTexture' in v && v.isTexture && !(v instanceof THREE.Texture))throw Error('旧textureの構築環境を確認できません。');
          if(Array.isArray(v))v.forEach(check);else if('value' in v)check(v.value);};
        Object.values(material).forEach(check);
      }
    });
  } catch(error) { disposeModelResources(root); throw error; }

  return root;
}

// ---- 各フォーマット --------------------------------------------------------------

interface CloseableBitmap {
  readonly width: number;
  readonly height: number;
  close(): void;
}

function closeableBitmap(value: unknown): CloseableBitmap | null {
  if (value === null || typeof value !== 'object') return null;
  const candidate = value as Partial<CloseableBitmap>;
  return typeof candidate.width === 'number' && typeof candidate.height === 'number' &&
    typeof candidate.close === 'function'
    ? candidate as CloseableBitmap
    : null;
}

function materialTextures(material: THREE.Material): THREE.Texture[] {
  const textures = new Set<THREE.Texture>();
  const collect = (value: unknown): void => {
    if (value instanceof THREE.Texture) {
      textures.add(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry);
      return;
    }
    if (value !== null && typeof value === 'object' && 'value' in value) {
      collect((value as { readonly value?: unknown }).value);
    }
  };
  for (const value of Object.values(material as unknown as Record<string, unknown>)) collect(value);
  return [...textures];
}

function modelResources(root: THREE.Object3D): {
  readonly geometries: Set<THREE.BufferGeometry>;
  readonly materials: Set<THREE.Material>;
  readonly textures: Set<THREE.Texture>;
  readonly bitmaps: Set<CloseableBitmap>;
} {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  const textures = new Set<THREE.Texture>();
  const bitmaps = new Set<CloseableBitmap>();
  root.traverse((object) => {
    if (!(object instanceof THREE.Mesh) && !(object instanceof THREE.Points) && !(object instanceof THREE.Line)) return;
    geometries.add(object.geometry as THREE.BufferGeometry);
    const entries = Array.isArray(object.material) ? object.material : [object.material];
    for (const material of entries) {
      materials.add(material);
      for (const texture of materialTextures(material)) {
        textures.add(texture);
        const bitmap = closeableBitmap(texture.source.data);
        if (bitmap !== null) bitmaps.add(bitmap);
      }
    }
  });
  return { geometries, materials, textures, bitmaps };
}

/**
 * GLTFなどの通常Three.jsモデルが所有するGPU/decoded-image資源を重複なく解放する。
 * Spark objectはこのhelperの対象外。
 */
export function disposeModelResources(root: THREE.Object3D): void { releaseOwnedModel(root); }
export function disposeMaterialResources(materials: Iterable<THREE.Material>): void { releaseOwnedMaterials(materials); }

export async function decodeImageBitmapWithinMaxEdge(
  blob: Blob,
  maxEdge: number,
  decode: typeof createImageBitmap = globalThis.createImageBitmap,
): Promise<ImageBitmap> {
  if (typeof decode !== 'function') throw new Error('ImageBitmap decode is unavailable on this device');
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const dimensions = rasterDimensions(bytes, blob.type);
  if (dimensions === null) throw new Error(`unsupported embedded raster type: ${blob.type || 'unknown'}`);
  const fitted = fitRasterWithinMaxEdge(dimensions, maxEdge);
  const options: ImageBitmapOptions = {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  };
  if (fitted.width !== dimensions.width || fitted.height !== dimensions.height) {
    options.resizeWidth = fitted.width;
    options.resizeHeight = fitted.height;
    options.resizeQuality = 'high';
  }
  const bitmap = await decode(blob, options);
  if (Math.max(bitmap.width, bitmap.height) > maxEdge) {
    const closeable = closeableBitmap(bitmap);
    if (closeable !== null) closeBitmapOnce(closeable);
    throw new Error(`embedded texture exceeded the ${maxEdge}px runtime limit after decode`);
  }
  return bitmap;
}

class BoundedImageBitmapLoader extends THREE.ImageBitmapLoader {
  private decodeTail: Promise<void> = Promise.resolve();

  constructor(
    manager: THREE.LoadingManager,
    private readonly maxEdge: number,
    private readonly onFailure: (error: Error) => void,
    private readonly onDecoded: (bitmap: ImageBitmap) => void,
  ) {
    super(manager);
  }

  override load(
    requestedUrl: string,
    onLoad?: (data: ImageBitmap) => void,
    _onProgress?: (event: ProgressEvent) => void,
    onError?: (err: unknown) => void,
  ): void {
    const withPath = this.path === undefined ? requestedUrl : `${this.path}${requestedUrl}`;
    const url = this.manager.resolveURL(withPath);
    this.manager.itemStart(url);
    const credentials: RequestCredentials = this.crossOrigin === 'anonymous' ? 'same-origin' : 'include';
    const pending = this.decodeTail.then(() => fetch(url, { credentials, headers: this.requestHeader }))
      .then(async (response) => {
        if (!response.ok) throw new Error(`embedded texture request failed (${response.status})`);
        return decodeImageBitmapWithinMaxEdge(await response.blob(), this.maxEdge);
      });
    this.decodeTail = pending.then(() => undefined, () => undefined);
    void pending
      .then((bitmap) => {
        this.onDecoded(bitmap);
        onLoad?.(bitmap);
      })
      .catch((reason: unknown) => {
        const error = reason instanceof Error ? reason : new Error(String(reason));
        this.onFailure(error);
        if (url.startsWith('blob:')) globalThis.URL.revokeObjectURL(url);
        onError?.(error);
        this.manager.itemError(url);
      })
      .finally(() => this.manager.itemEnd(url));
  }
}

class MetadataOnlyImageBitmapLoader extends THREE.Loader<ImageBitmap> {
  readonly isImageBitmapLoader = true as const;

  constructor(
    manager: THREE.LoadingManager,
    private readonly shape: ProofImageShape = { width: 1, height: 1 },
    private readonly policy?: { readonly requireBlobUrl?: boolean; readonly signal?: AbortSignal; readonly isClosed?: () => boolean; readonly onFailure?: (err: Error) => void },
  ) {
    super(manager);
  }

  override load(
    requestedUrl: string,
    onLoad?: (data: ImageBitmap) => void,
    _onProgress?: (event: ProgressEvent) => void,
    onError?: (err: unknown) => void,
  ): void {
    const withPath = this.path === undefined ? requestedUrl : `${this.path}${requestedUrl}`;
    const url = this.manager.resolveURL(withPath);
    this.manager.itemStart(url);
    const fail = (err: Error) => {
      this.policy?.onFailure?.(err);
      this.manager.itemError(url);
      onError?.(err);
      this.manager.itemEnd(url);
    };
    queueMicrotask(() => {
      if (this.policy?.signal?.aborted) {
        fail(new DOMException('Operation aborted', 'AbortError') as unknown as Error);
        return;
      }
      if (this.policy?.isClosed?.()) {
        fail(Error('表示の準備を終了しました。'));
        return;
      }
      if (this.policy?.requireBlobUrl && !url.startsWith('blob:')) {
        fail(Error('外部参照のあるモデルは表示できません。'));
        return;
      }
      // Material/canonical inspection needs verified shape metadata only. A non-rendered
      // placeholder lets GLTFLoader bind texture/source/sampler tables without decoding pixels.
      onLoad?.({ width: this.shape.width, height: this.shape.height } as ImageBitmap);
      this.manager.itemEnd(url);
    });
  }
}

function loadGltf(
  bytes: Uint8Array,
  warnings: string[],
  texturePolicy?: GltfTexturePolicy,
  resources?: RasterResources,
  signal?: AbortSignal,
  reviewTextureFrames = false,
  proofImages?: readonly ProofImageShape[],
): Promise<THREE.Object3D> {
  if (proofImages !== undefined && (reviewTextureFrames || texturePolicy)) {
    return Promise.reject(Error('テクスチャの検証方針が一致しません。'));
  }
  const native = createRasterLoadScope(resources, signal);
  // 外部URI参照はオフライン原則により拒否する（docs/03 §5）。
  // data:/blob: 以外の参照は空データに差し替え、警告として報告する。
  const manager = new THREE.LoadingManager();
  manager.setURLModifier((url) => {
    if (url.startsWith('data:') || url.startsWith('blob:')) return url;
    warnings.push(`外部URI参照をブロックしました: ${url.slice(0, 120)}`);
    return 'data:application/octet-stream;base64,';
  });
  const loader = new GLTFLoader(manager);
  let parserObjects: Iterable<object> = [];
  loader.register(parser => { parserObjects=parser.associations.keys(); trackGltfImages(parser); return { name:'LOCIVIEW_texture_origin' }; });
  const textureFailures: Error[] = [];
  const decodedBitmaps = new Set<CloseableBitmap>();
  let parseSettled = false, modelClosed = false;
  const releaseDecodedBitmaps = (): void => {
    for (const bitmap of decodedBitmaps) closeBitmapOnce(bitmap);
    decodedBitmaps.clear();
  };
  loader.register(parser => ({ name:'LOCIVIEW_full_image_ownership', beforeRoot: async () => {
    if (texturePolicy) return;
    if (proofImages !== undefined) {
      if (resources?.snapshot().closed) throw Error('表示の準備を終了しました。');
      signal?.throwIfAborted();
      const imageDefs = Array.isArray(parser.json.images) ? parser.json.images : [];
      if (imageDefs.length !== proofImages.length) throw Error('保存した画像数が一致しません。');
      const loadSource = parser.loadImageSource.bind(parser);
      parser.loadImageSource = (index, imageLoader) => {
        const image = imageDefs[index];
        const shape = proofImages[index];
        if (!image || image.uri !== undefined || !Number.isSafeInteger(image.bufferView) || !shape ||
          !Number.isSafeInteger(shape.width) || !Number.isSafeInteger(shape.height) || shape.width <= 0 || shape.height <= 0) {
          const failure = Error('保存した画像参照の整合性を確認できません。');
          textureFailures.push(failure);
          return Promise.reject(failure);
        }
        if (imageLoader !== parser.textureLoader) {
          const failure = Error('保存したテクスチャローダ形式が未対応です。');
          textureFailures.push(failure);
          return Promise.reject(failure);
        }
        const proofLoader = new MetadataOnlyImageBitmapLoader(manager, shape, {
          requireBlobUrl: true,
          signal,
          isClosed: () => modelClosed || Boolean(resources?.snapshot().closed),
          onFailure: err => textureFailures.push(err),
        }) as unknown as THREE.ImageBitmapLoader;
        return loadSource(index, proofLoader);
      };
      return;
    }
    if (!(parser.textureLoader instanceof THREE.ImageBitmapLoader)) return;
    class OwnedImages extends THREE.ImageBitmapLoader {
      constructor(private readonly jpegBuffer?: () => Promise<ArrayBuffer>) { super(manager); }
      override load(url:string, done?:(bitmap:ImageBitmap)=>void, progress?:(event:ProgressEvent)=>void, error?:(e:unknown)=>void) {
        return native.load((loaded, failed) => {
          const bitmap = () => super.load(url, loaded, progress, failed);
          if (!this.jpegBuffer) return bitmap();
          manager.itemStart(url);
          void this.jpegBuffer().then(decodeNativeJpegFrame).then(frame => {
            if (frame) loaded(frame);
            else bitmap();
          }).catch(reason => { manager.itemError(url); failed(reason); }).finally(() => manager.itemEnd(url));
        }, bitmap => {
          if (modelClosed) {
            closeBitmapOnce(bitmap);
            if (this.jpegBuffer && url.startsWith('blob:')) URL.revokeObjectURL(url);
            error?.(Error('モデルの読込を取り消しました。'));
            return;
          }
          decodedBitmaps.add(bitmap);
          done?.(bitmap);
        }, reason => {
          if (this.jpegBuffer && url.startsWith('blob:')) URL.revokeObjectURL(url);
          if (resources) textureFailures.push(reason instanceof Error ? reason : new Error('画像の準備を完了できません。'));
          error?.(reason);
        });
      }
    }
    const ownedImages = (jpegBuffer?: () => Promise<ArrayBuffer>) => new OwnedImages(jpegBuffer)
      .setOptions({...parser.textureLoader.options}).setCrossOrigin(parser.options.crossOrigin).setRequestHeader(parser.options.requestHeader);
    parser.textureLoader = ownedImages();
    if (reviewTextureFrames && resources && typeof ImageDecoder !== 'undefined') {
      const loadSource = parser.loadImageSource.bind(parser);
      parser.loadImageSource = (index, imageLoader) => {
        const image = parser.json.images[index];
        if (imageLoader === parser.textureLoader && image.mimeType === 'image/jpeg' && Number.isSafeInteger(image.bufferView) && image.uri === undefined) {
          // The pinned parser still constructs this texture and owns its source/UV/sampler binding.
          return loadSource(index, ownedImages(() => parser.getDependency('bufferView', image.bufferView)));
        }
        return loadSource(index, imageLoader);
      };
    }
  } }));
  if (texturePolicy?.kind === 'skip') {
    loader.register((parser) => ({
      name: 'LOCIVIEW_skip_texture_decode',
      beforeRoot: async () => {
        parser.textureLoader = new MetadataOnlyImageBitmapLoader(manager) as unknown as THREE.ImageBitmapLoader;
      },
    }));
  } else if (texturePolicy?.kind === 'max-edge') {
    const maxEdge = texturePolicy.maxEdge;
    fitRasterWithinMaxEdge({ width: 1, height: 1 }, maxEdge);
    loader.register((parser) => ({
      name: 'LOCIVIEW_bounded_texture_decode',
      beforeRoot: async () => {
        parser.textureLoader = new BoundedImageBitmapLoader(
          manager,
          maxEdge,
          (error) => textureFailures.push(error),
          (bitmap) => {
            const closeable = closeableBitmap(bitmap);
            if (closeable === null) return;
            if (parseSettled) closeBitmapOnce(closeable);
            else decodedBitmaps.add(closeable);
          },
        )
          .setCrossOrigin(parser.options.crossOrigin)
          .setRequestHeader(parser.options.requestHeader) as THREE.ImageBitmapLoader;
      },
    }));
  }
  // バッファをコピーせずそのまま渡す（38MBのGLBで38MBの無駄なコピーが発生していた。
  // iOSのメモリ上限に直結するため重要）。GLTFLoaderはバッファを破棄しない。
  const buf =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  return new Promise<THREE.Object3D>((resolve, reject) => {
    loader.parse(
      buf as ArrayBuffer,
      '',
      (gltf) => {
        parseSettled = true;
        if (textureFailures.length > 0) {
          modelClosed=true;
          try { releaseOwnedResources(gltf.scenes, [...parserObjects], decodedBitmaps); releaseDecodedBitmaps(); }
          catch (error) { reject(error); return; }
          reject(resources ? textureFailures[0]! : new Error(`embedded texture activation failed: ${textureFailures[0]!.message}`));
          return;
        }
        rememberModelOwner(gltf.scene, [...gltf.scenes,...parserObjects], decodedBitmaps, () => { modelClosed=true; });
        resolve(gltf.scene);
      },
      (err) => {
        parseSettled = true; modelClosed=true;
        try { releaseOwnedResources([], [...parserObjects], decodedBitmaps); releaseDecodedBitmaps(); }
        catch (error) { reject(error); return; }
        reject(err instanceof Error ? err : new Error('GLTF parse error'));
      },
    );
  }).finally(() => native.dispose());
}

async function loadObj(bytes: Uint8Array, deps: LoadDeps, warnings: string[]): Promise<THREE.Object3D> {
  const objLoader = new OBJLoader(), materials: THREE.Material[] = [];
  const pendingTextures = new Set<THREE.Texture>();
  let pending = false, finish = () => {}, closed = false;
  const settled = new Promise<void>(resolve => { finish = resolve; });
  const abort = () => {
    closed = true;
    // TextureLoader assigns image only on completion. Retain ownership until
    // its manager settles; cancelling must not return with an unowned late image.
  };
  let group: THREE.Group | undefined;
  deps.signal?.addEventListener('abort', abort, { once: true });
  try {
    if (deps.mtlText !== undefined) {
      try {
        const manager = new THREE.LoadingManager();
        manager.onStart = () => { pending = true; };
        manager.onLoad = () => finish();
        manager.setURLModifier(url => { if (url.startsWith('data:') || url.startsWith('blob:')) return url;
          warnings.push(`外部URI参照をブロックしました: ${url.slice(0,120)}`); return 'data:application/octet-stream;base64,'; });
        const mtl = new MTLLoader(manager).parse(deps.mtlText, '');
        trackMtlTextures(mtl, texture => pendingTextures.add(texture as THREE.Texture));
        try { mtl.preload(); objLoader.setMaterials(mtl); }
        finally { materials.push(...Object.values(mtl.materials)); }
      } catch {
        warnings.push('.mtlの解析に失敗したため既定マテリアルを使用します');
      }
    }
    group = objLoader.parse(decoder.decode(bytes));
    rememberModelOwner(group, materials, new Set(), () => { closed = true; });
    if (pending) await settled;
    deps.signal?.throwIfAborted();
    if (closed) throw new DOMException('Model preparation cancelled', 'AbortError');
    group.traverse(o => {
      if (o instanceof THREE.Mesh) {
        const geom = o.geometry as THREE.BufferGeometry;
        if (geom.getAttribute('normal') === undefined) geom.computeVertexNormals();
      }
    });
    return group;
  } catch (error) {
    abort();
    if (pending) await settled;
    releaseOwnedResources(group ? [group] : [], [...materials, ...pendingTextures]);
    throw error;
  } finally { deps.signal?.removeEventListener('abort', abort); }
}

function loadStl(bytes: Uint8Array): THREE.Object3D {
  const geom = new STLLoader().parse(new Uint8Array(bytes).buffer);
  if (geom.getAttribute('normal') === undefined) geom.computeVertexNormals();
  const hasColors = geom.hasAttribute('color');
  const mat = new THREE.MeshStandardMaterial({
    color: hasColors ? 0xffffff : 0x9aa4af,
    vertexColors: hasColors,
    metalness: 0.1,
    roughness: 0.8,
  });
  mat.name = 'STL';
  const mesh = new THREE.Mesh(geom, mat);
  mesh.name = 'STL';
  return mesh;
}

function loadPly(bytes: Uint8Array): THREE.Object3D {
  const geom = new PLYLoader().parse(new Uint8Array(bytes).buffer);
  const hasColors = geom.hasAttribute('color');
  const isMesh = geom.index !== null && geom.index.count > 0;
  if (isMesh) {
    if (geom.getAttribute('normal') === undefined) geom.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({
      color: hasColors ? 0xffffff : 0x9aa4af,
      vertexColors: hasColors,
      metalness: 0.1,
      roughness: 0.8,
    });
    mat.name = 'PLY';
    const mesh = new THREE.Mesh(geom, mat);
    mesh.name = 'PLY';
    return mesh;
  }
  // 点群 (docs/04 §6)。点サイズはViewerCore側でモデル規模に応じて調整する
  const mat = new THREE.PointsMaterial({
    size: 1,
    sizeAttenuation: true,
    color: hasColors ? 0xffffff : 0x9aa4af,
    vertexColors: hasColors,
  });
  mat.name = 'PLY points';
  const points = new THREE.Points(geom, mat);
  points.name = 'PLY points';
  return points;
}
