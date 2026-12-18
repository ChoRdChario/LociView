import type { GsDemand } from '../viewer/gsDecodeQueue';
import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { closeBitmapOnce, disposeModelResources } from '../viewer/loaders';
import { isPointModel, isGsModel, isMeshSourceModel, type ValidatedModel, type ValidatedPoint } from '../projectFiles/pointPly';
import { decodeMeshSource } from '../projectFiles/meshDecode';
import { meshSourceFormat } from '../domain/meshSource';
import type { ValidatedGs } from '../projectFiles/gsPly';
import { createPointSurface } from '../viewer/pointSurface';
import type { ValidatedGlb } from '../projectFiles/glb';
import type { ValidationContent } from '../projectFiles/content';
import { renderModel, isSavedModel, type ValidationModelClosure, type DisplayModelVersion, type ReadonlyRenderModel } from './modelTypes';
import type { ResidentSurface } from './viewportPicking';
import { placementMatrix } from './viewportModel';
import { canonical, same } from '../domain/projectGraphSupport';
import type { JsonObject } from '../domain/values';
import type { MeshMaterialSource } from '../domain/meshMaterialSource';
import { validationMaterialSlots, validationMaterialIssue,validationMaterialCoverage,smoothMaterialDisplayNotice, type ValidationMaterialEffects } from './validationMaterials';
import { patchBinaryMask, type CoverageMaterial } from '../viewer/hardChroma';
import {patchSmoothCoverage} from '../viewer/smoothMaterial';
import { applyVirtualMap } from '../viewer/virtualMap';
import { decodeOccurrenceGlb, type DecodedOccurrenceSlot } from '../projectFiles/glbOccurrences';
import { materialForDisplay } from '../domain/materialIntent';
import { readOwnedGlbProof } from '../viewer/compat180/proof';
import { trackGltfImages, snapshotTargets, assertTargetTables } from '../viewer/compat180/sceneProof';
import { createRasterLoadScope, retainRasterModelReadStage } from '../viewer/rasterLoadScope';
import type { RasterResources, ModelRasterFacts } from '../viewer/rasterResources';

type ResidentTiming = (stage: string, milliseconds: number) => void;
function measureResident<T>(timing: ResidentTiming | undefined, stage: string, action: () => Promise<T>): Promise<T> {
  if (!timing) return action();
  const started = performance.now();
  return action().finally(() => { try { timing(stage, performance.now() - started); } catch { /* Diagnostics cannot change readiness or resource ownership. */ } });
}

export interface SavedModelResidentPort {
  idle?(): Promise<void>;
  readonly rasterResources?: RasterResources;
  /** A released source must stay on this renderer until its template is retired. */
  isGpuOnly?(texture: THREE.Texture): boolean;
  bindTextureUpload?(upload: TextureUpload): () => void;
  demand?(models: readonly (ValidationModelClosure | ReadonlyRenderModel)[], photo?: { representationId: string; signal: AbortSignal }): void;
  retry?(): void;
  state?(model: ValidationModelClosure | ReadonlyRenderModel): { phase:'loading'|'ready'|'failed'; issue?:string };
  label?(model:ValidationModelClosure|ReadonlyRenderModel):string;
  subscribe?(changed:()=>void):()=>void;
  gsPending?(models:readonly (ValidationModelClosure|ReadonlyRenderModel)[]):boolean;
  gsDemand?(model: ValidationModelClosure | ReadonlyRenderModel): GsDemand | null; create(model: ValidationModelClosure | ReadonlyRenderModel, effects?: ValidationMaterialEffects,smoothDisplay?:boolean): ResidentSurface; dispose(): void }
export interface ValidationResidentCache extends SavedModelResidentPort { prepare(versions: readonly DisplayModelVersion[]): Promise<void>;
  readonly ready:Promise<void>;
  validate(c: ValidationModelClosure, effects?: ValidationMaterialEffects): void }
type TextureUpload = ((texture: THREE.Texture) => void) & {
  install?: (root: THREE.Object3D, textures: Set<THREE.Texture>, image: Blob, bitmap: ImageBitmap,
    current: () => boolean) => Promise<boolean>;
};
interface PendingImage {
  readonly data: ArrayBuffer;
  readonly type: 'image/png' | 'image/jpeg';
  readonly width: number;
  readonly height: number;
  readonly textures: Set<THREE.Texture>;
}
export interface DecodedValidationModel { pendingImages?: PendingImage[]; readonly raster?: ModelRasterFacts; point?: ValidatedPoint; gs?: ValidatedGs; proxy?:DecodedValidationModel; proxyIssue?:string; root: THREE.Object3D; materialLocators: ReadonlyMap<THREE.Material, JsonObject>; occurrenceSlots?: readonly DecodedOccurrenceSlot[]; dispose(): void }

// The same image can back several samplers. A notification for just one of
// them is insufficient. If any never uploads, leave cleanup to the template.
function groupTextures(root: THREE.Object3D) {
  const groups = new Map<object, Set<THREE.Texture>>();
  root.traverse(node => {
    if (!(node instanceof THREE.Mesh)) return;
    for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      for (const field of Object.values(material)) {
        if (!(field instanceof THREE.Texture)) continue;
        const image = field.source.data as ImageBitmap;
        const textures = groups.get(image) ?? new Set<THREE.Texture>();
        textures.add(field);
        groups.set(image, textures);
      }
    }
  });
  return groups;
}

function releaseUploadedImages(root: THREE.Object3D, owned: Set<ImageBitmap>, gpuOnly: WeakSet<THREE.Texture>) {
  for (const [data, textures] of groupTextures(root)) {
    const image = data as ImageBitmap;
    if (!owned.has(image) || [...textures].some(texture => texture.onUpdate)) continue;
    const pending = new Set(textures);
    for (const texture of textures) {
      const reset = () => { pending.add(texture); };
      texture.addEventListener('dispose', reset);
      texture.onUpdate = () => {
        pending.delete(texture);
        if (pending.size) return;
        for (const alias of textures) {
          gpuOnly.add(alias);
          alias.onUpdate = null;
        }
        closeBitmapOnce(image);
      };
    }
  }
}

/** No arbitrary URL/path input. The caller supplies already inspected, owned GLB bytes. */
export async function decodeValidationModel(source: ValidatedGlb, signal?: AbortSignal, resources?: RasterResources, reviewTextureFrames = false, proofOnly = false,
  gpuOnly?: WeakSet<THREE.Texture>, serial = false): Promise<DecodedValidationModel> {
  signal?.throwIfAborted();
  if (reviewTextureFrames && proofOnly) throw Error('テクスチャの検証方針が一致しません。');
  if (source.occurrences) return decodeOccurrenceGlb(source, signal, resources,
    proofOnly || serial ? source.raster?.images : undefined, proofOnly);
  const { bytes, ...metadata } = source;
  const ownedBytes = bytes.slice();
  source = { ...structuredClone(metadata), bytes: ownedBytes };
  const shapes = resources && source.raster?.images.length ? source.raster.images : undefined;
  // Each binding has a distinct identity, even when several images have the same size.
  const staged = serial && gpuOnly && !proofOnly && shapes;
  const proofImages = proofOnly || staged ? shapes?.map(({ width, height }) => ({ width, height })) : undefined;
  // Only the old material table can use dimensions on a visible model.
  // The real display loader below must still decode and match every bound image.
  const legacyImages = gpuOnly ? shapes : proofImages;
  const legacy = await readOwnedGlbProof(ownedBytes, { signal, rasterResources: resources }, reviewTextureFrames && !legacyImages, legacyImages);
  signal?.throwIfAborted();
  const manager = new THREE.LoadingManager(), owned = new Set<ImageBitmap>();
  const native = createRasterLoadScope(resources, signal);
  const materialLocators = new Map<THREE.Material, JsonObject>();
  const sourceLocators = new Set(source.materials.map(s => canonical(s.sourceLocator!)));
  const all = new THREE.Group(); let failed = false, closed = false;
  manager.setURLModifier(url => { if (!url.startsWith('blob:')) throw Error('外部参照のあるモデルは表示できません。'); return url; });
  manager.onError = () => { failed = true; };
  const dispose = () => {
    if (closed) return; closed = true;
    // The shared disposer owns reachable bitmaps; close only unreachable late/failed decodes here.
    all.traverse(node => { if (node instanceof THREE.Mesh) for (const material of Array.isArray(node.material) ? node.material : [node.material]) {
      for (const field of Object.values(material)) if (field instanceof THREE.Texture) owned.delete(field.source.data as ImageBitmap);
    } });
    disposeModelResources(all); for (const bitmap of owned) bitmap.close(); owned.clear(); materialLocators.clear();
  };
  class TrackedImages extends THREE.ImageBitmapLoader {
    override load(url: string, done?: (bitmap: ImageBitmap) => void, progress?: (event: ProgressEvent) => void, error?: (e: unknown) => void) {
      return native.load((loaded, failed) => super.load(url, loaded, progress, failed), bitmap => {
        if (closed) { bitmap.close(); error?.(Error('表示を取り消しました。')); return; }
        owned.add(bitmap); done?.(bitmap);
      }, e => { failed = true; error?.(e); });
    }
  }
  class ProofImages extends THREE.Loader<ImageBitmap> {
    readonly isImageBitmapLoader = true as const;
    constructor(private readonly shape: { readonly width: number; readonly height: number }) { super(manager); }
    override load(requestedUrl: string, done?: (bitmap: ImageBitmap) => void, _progress?: (event: ProgressEvent) => void, error?: (e: unknown) => void) {
      const withPath = this.path === undefined ? requestedUrl : `${this.path}${requestedUrl}`;
      const url = this.manager.resolveURL(withPath);
      this.manager.itemStart(url);
      queueMicrotask(() => {
        if (signal?.aborted) { this.manager.itemError(url); error?.(new DOMException('Operation aborted', 'AbortError')); this.manager.itemEnd(url); return; }
        if (closed || resources?.snapshot().closed) { failed = true; this.manager.itemError(url); error?.(Error('表示を取り消しました。')); this.manager.itemEnd(url); return; }
        if (!url.startsWith('blob:')) { failed = true; this.manager.itemError(url); error?.(Error('外部参照のあるモデルは表示できません。')); this.manager.itemEnd(url); return; }
        done?.(this.shape as ImageBitmap);
        this.manager.itemEnd(url);
      });
    }
  }
  try {
    const loader = new GLTFLoader(manager);
    loader.register(parser => { trackGltfImages(parser); return { name: 'LOCIVIEW_validation_saved_png', beforeRoot: async () => {
      parser.textureLoader = new TrackedImages(manager).setOptions({ premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
      if (proofImages) {
        if (resources?.snapshot().closed) throw Error('表示の準備を終了しました。');
        const imageDefs = Array.isArray(parser.json.images) ? parser.json.images : [];
        if (imageDefs.length !== proofImages.length) throw Error('保存した画像数が一致しません。');
        const loadSource = parser.loadImageSource.bind(parser);
        parser.loadImageSource = (index, imageLoader) => {
          const image = imageDefs[index] as { uri?: unknown; bufferView?: unknown } | undefined;
          const shape = proofImages[index];
          if (!image || image.uri !== undefined || !Number.isSafeInteger(image.bufferView) || !shape ||
            !Number.isSafeInteger(shape.width) || !Number.isSafeInteger(shape.height) || shape.width <= 0 || shape.height <= 0) {
            failed = true;
            return Promise.reject(Error('保存した画像参照の整合性を確認できません。'));
          }
          if (imageLoader !== parser.textureLoader) {
            failed = true;
            return Promise.reject(Error('保存したテクスチャローダ形式が未対応です。'));
          }
          return loadSource(index, new ProofImages(shape) as unknown as THREE.ImageBitmapLoader);
        };
      }
    }, loadMesh: async index => {
      const mesh = await parser.loadMesh(index);
      if (closed) { disposeModelResources(mesh); throw Error('モデルの表示を取り消しました。'); }
      all.add(mesh); // Own resources before inspecting; load failure can precede scene construction.
      mesh.traverse(node => {
        if (!(node instanceof THREE.Mesh)) return;
        // Pinned loader supplies primitives; its declaration currently omits that field.
        const association = parser.associations.get(node) as { meshes?: number; primitives?: number } | undefined, primitiveIndex = association?.primitives;
        if (association?.meshes !== index || !Number.isSafeInteger(primitiveIndex)) throw Error('材質と面の対応を確認できません。');
        const primitive = parser.json.meshes[index]?.primitives[primitiveIndex!];
        if (!primitive || Array.isArray(node.material)) throw Error('材質の対応形式が未対応です。');
        const materialIndex = parser.associations.get(node.material)?.materials;
        const locator: JsonObject = primitive.material === undefined ? { kind: 'representationMaterial', slotIndex: 0 } :
          { kind: 'gltfMaterial', materialIndex: primitive.material };
        if (materialIndex !== primitive.material || !sourceLocators.has(canonical(locator)) ||
          materialLocators.has(node.material) && !same(materialLocators.get(node.material), locator))
          throw Error('保存した材質と表示する面が一致しません。');
        materialLocators.set(node.material, locator);
      });
      return mesh;
    } }; });
    // The pre-await capture above already owns an exact, private buffer.
    const gltf = await loader.parseAsync(source.bytes.buffer as ArrayBuffer, '');
    all.add(...gltf.scenes); const root = gltf.scene;
    signal?.throwIfAborted();
    assertTargetTables(legacy.table, snapshotTargets(root, legacy.table.rows));
    if (failed || !root) throw Error('モデルのテクスチャを表示できません。');
    let triangles = 0;
    root.updateMatrixWorld(true);
    root.traverse(node => { if (node instanceof THREE.Mesh) {
      if (Array.isArray(node.material) || !materialLocators.has(node.material)) throw Error('表示する材質の対応がありません。');
      triangles += (node.geometry.index?.count ?? node.geometry.getAttribute('position').count) / 3;
    } });
    const expected = source.surfaceRanges.reduce((n, r) => n + Number(r.count), 0);
    const bounds = new THREE.Box3().setFromObject(root, true), actual = [...bounds.min.toArray(), ...bounds.max.toArray()];
    if (triangles !== expected || actual.some((v, i) => !Number.isFinite(v) ||
      Math.abs(v - [...source.bounds.min, ...source.bounds.max][i]!) > 1e-6 * Math.max(1, Math.abs(v))))
      throw Error('保存したモデルと描画した形状が一致しません。');
    if (staged && proofImages) {
      // Keep only the pinned parser's encoded views. Its blob URLs expire as soon as it loads.
      const groups = groupTextures(all), pendingImages: PendingImage[] = [];
      for (const [index, binding] of proofImages.entries()) {
        const textures = groups.get(binding);
        if (!textures) continue;
        groups.delete(binding);
        const { bufferView, mimeType } = gltf.parser.json.images[index];
        const data: unknown = await gltf.parser.getDependency('bufferView', bufferView);
        signal?.throwIfAborted();
        if (!(data instanceof ArrayBuffer) || !data.byteLength || (mimeType !== 'image/png' && mimeType !== 'image/jpeg'))
          throw Error('モデルの画像を確認できません。');
        pendingImages.push({ ...binding, type: mimeType, data, textures });
      }
      if (groups.size) throw Error('モデルの画像参照が一致しません。');
      if (pendingImages.length) return { root, materialLocators, pendingImages, dispose };
    }
    if (gpuOnly && shapes && !proofOnly) releaseUploadedImages(all, owned, gpuOnly);
    return { root, materialLocators, dispose };
  } catch (error) { dispose(); throw error; } finally { await native.dispose(); }
}

/** Reusable resident cache, scoped to one opened validation Project; never shared metadata. */
type RenderContent = {
  /** Only the interactive viewport supplies a renderer after the initial checks. */
  serialTextures?: boolean;
  modelContent?(record: JsonObject, readOnly?: boolean, signal?: AbortSignal): Promise<ValidatedModel>;
  model?(record: JsonObject): Promise<ValidatedGlb>;
};
export async function prepareValidationResidents(versions: readonly DisplayModelVersion[], content: RenderContent,
  decode: (source: ValidatedGlb, signal?: AbortSignal) => Promise<DecodedValidationModel> = decodeValidationModel, progressive = false, resources?: RasterResources, timing?: ResidentTiming): Promise<ValidationResidentCache> {
  const models = (rows: readonly DisplayModelVersion[]) => rows.map(v => {
    if (!isSavedModel(v.closure)) throw Error('実モデルの保存本体を選択してください。'); return renderModel(v.closure);
  });
  const core = await prepareReadonlyResidents(models(versions), content, decode, progressive, resources, timing);
  return { ...core, label: c => versions.find(v=>v.assetId===renderModel(c).assetId)?.label??'3Dモデル', prepare: next => core.prepare(models(next)) };
}
export async function prepareReadonlyResidents(initial: readonly ReadonlyRenderModel[], content: RenderContent,
  decode: (source: ValidatedGlb, signal?: AbortSignal) => Promise<DecodedValidationModel> = decodeValidationModel, progressive = false, resources?: RasterResources, timing?: ResidentTiming,
  initialDemand?: readonly ReadonlyRenderModel[]) {
  const lifetime = new AbortController();
  const gpuOnly = new WeakSet<THREE.Texture>();
  const templates = new Map<string, { record: string; model: DecodedValidationModel }>();
  type Checked = { record: string; point: boolean; needsViewport: boolean; classes: { locator: JsonObject; kind: 'basic' | 'standard' | 'phong' | 'unsupported' }[] };
  const checked = new Map<string, Checked>();
  const failures=new Map<string,string>(),listeners=new Set<()=>void>();
  let cleanupFailure: unknown;
  let upload: TextureUpload | undefined, transferring: DecodedValidationModel | undefined;
  const retire = (model: DecodedValidationModel) => {
    // The in-flight decode owns its CPU lease until even a late bitmap has closed.
    if (model === transferring) return;
    try { model.dispose(); } catch (error) { cleanupFailure ??= error; throw error; }
  };
  const notify=()=>{for(const changed of listeners)changed();};
  const uses=new Map<string,number>();let wanted=new Set<string>();
  const collect=()=>{if(closed)return;for(const [key,item]of templates)if(!wanted.has(key)&&!uses.get(key)){retire(item.model);templates.delete(key);}};
  const live = new Set<() => void>(); let closed = false, preparing = false;
  let demandTask: Promise<void> | null = null, demandQueued = false;
  const preparations = new Set<Promise<void>>();
  let demanded = new Map<string, ReadonlyRenderModel>();
  let pendingPhoto: { representationId: string; signal: AbortSignal } | undefined;
  const keyFor=(c:ValidationModelClosure|ReadonlyRenderModel)=>`${c.representation.id}/${c.proxy?.id??''}`;
  const dispose = () => { if (closed) return; closed = true; lifetime.abort(); for (const release of [...live]) release();
    for (const item of templates.values()) retire(item.model); templates.clear();checked.clear();demanded.clear();listeners.clear(); };
  const loadSingle = (record: JsonObject, proxy = false, photo?: AbortSignal, canDeferBitmaps?: () => boolean, markDeferred?: () => void) => {
    const blob = record.blob as JsonObject | undefined, count = blob?.byteLength;
    if (resources && (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0)) throw Error('保存したモデルの容量を確認してください。');
    return measureResident(timing, 'render.model.load', () => retainRasterModelReadStage<ValidatedModel, DecodedValidationModel>(typeof count === 'number' ? count : 0, record.contentKind === 'gaussianSplat' ? undefined : resources,
      () => measureResident(timing, 'render.model.content', () => {
        if (!content.modelContent) return content.model!(record);
        return photo ? content.modelContent(record, false, photo) : content.modelContent(record);
      }), async source => {
        photo?.throwIfAborted();
        if (!same(nativeSpatialModelBounds(record, source), record.logicalBoundsAsset)) throw Error('保存したモデルの範囲が一致しません。');
        if (proxy && (isPointModel(source) || isGsModel(source))) throw Error('ピン配置用モデルを確認してください。');
        if (isGsModel(source)) return { gs: source, root: new THREE.Group(), materialLocators: new Map(), dispose() {} } as DecodedValidationModel;
        if (isPointModel(source)) return { point: source, root: new THREE.Group(), materialLocators: new Map(), dispose() {} } as DecodedValidationModel;
        const photoSignal = photo && typeof AbortSignal.any === 'function' && !isMeshSourceModel(source) && source.jpeg && !source.occurrences &&
          decode === decodeValidationModel ? AbortSignal.any([lifetime.signal, photo]) : undefined;
        // Occurrence loaders do not have a pending upload queue. Keep their
        // first material proof separate from the mounted viewport's decode.
        const occurrenceProof = content.serialTextures && canDeferBitmaps && (isMeshSourceModel(source) || source.occurrences);
        const proofOnly = !photoSignal && (proxy || !!occurrenceProof || Boolean(canDeferBitmaps?.())) &&
          Boolean(resources && source.raster?.images.length) && decode === decodeValidationModel;
        if (proofOnly) markDeferred?.();
        const reloadable = resources && content.modelContent && !proxy ? gpuOnly : undefined;
        const model = await measureResident<DecodedValidationModel>(timing, 'render.model.decode', () => isMeshSourceModel(source) ? decodeMeshSource(source, lifetime.signal, resources,
          proofOnly || content.serialTextures ? source.raster?.images : undefined, proofOnly) :
          photoSignal ? measureResident(timing, 'render.model.photo-return', () => decodeValidationModel(source, photoSignal, resources, true, false, reloadable, content.serialTextures)) :
          decode === decodeValidationModel ? decodeValidationModel(source, lifetime.signal, resources, false, proofOnly, reloadable, content.serialTextures) : decode(source, lifetime.signal));
        return source.raster ? { ...model, raster: source.raster } : model;
      }));
  };
  const load = async (c: ReadonlyRenderModel, photo?: AbortSignal, canDeferBitmaps?: () => boolean, markDeferred?: () => void): Promise<DecodedValidationModel> => {
    const model = await loadSingle(c.representation, false, photo, canDeferBitmaps, markDeferred);
    if (model.gs && c.proxy) try {
      model.proxy = await loadSingle(c.proxy, true);
      const original = model.dispose; model.dispose = () => { try { model.proxy?.dispose(); } finally { original(); } };
    } catch (error) { model.proxyIssue = error instanceof Error ? error.message : 'ピン配置用モデルを読み込めません。'; }
    if (closed) { retire(model); throw Error('画面を閉じました。'); } return model;
  };
  const remember = (c: ReadonlyRenderModel, model: DecodedValidationModel) => {
    checked.set(keyFor(c), { record: canonical(c.representation), point: !!model.point,
      needsViewport: !!(content.serialTextures && model.raster?.images.length),
      classes: [...model.materialLocators].map(([material, locator]) => ({ locator: structuredClone(locator), kind: material instanceof THREE.MeshBasicMaterial ? 'basic' :
        material instanceof THREE.MeshStandardMaterial ? 'standard' : material instanceof THREE.MeshPhongMaterial ? 'phong' : 'unsupported' })) });
  };
  const photoTransfers = new WeakMap<DecodedValidationModel, AbortSignal>();
  const uploadPending = async (key: string, model: DecodedValidationModel, send: TextureUpload) => {
    const images = model.pendingImages;
    if (!images || !resources) return;
    const photo = photoTransfers.get(model);
    const current = () => !closed && !photo?.aborted && upload === send && wanted.has(key) && templates.get(key)?.model === model;
    transferring = model;
    try {
      await resources.model(async () => {
        // Shallow template wrappers share this array. Drop each encoded buffer
        // after use, including from the retained disposal owner.
        images.reverse();
        while (images.length) {
          if (!current()) return;
          const image = images.pop()!;
          await resources.decode('retry', async signal => {
            if (!current()) return;
            const source = new Blob([image.data], { type: image.type });
            // Opaque JPEG has no alpha to preserve. Avoid a full-surface
            // premultiplication conversion on WebKit's first band draw.
            const opaqueBands = send.install && image.type === 'image/jpeg' && image.width * image.height > 1024 * 1024;
            const bitmap = await createImageBitmap(source,
              { premultiplyAlpha: opaqueBands ? 'default' : 'none', colorSpaceConversion: 'none' });
            try {
              signal.throwIfAborted();
              if (!current()) return;
              if (bitmap.width !== image.width || bitmap.height !== image.height) throw Error('保存した画像の寸法が一致しません。');
              if (send.install && await send.install(model.root, image.textures, source, bitmap, () => current() && !signal.aborted)) return;
              // GLTFLoader clones can share one Source. Set all aliases before initializing any of them.
              for (const texture of image.textures) texture.source.data = bitmap;
              for (const texture of image.textures) {
                if (!current()) return;
                send(texture);
                gpuOnly.add(texture);
              }
            } finally { closeBitmapOnce(bitmap); }
          }, () => {}, lifetime.signal);
        }
      }, lifetime.signal);
      if (current()) delete model.pendingImages;
    } catch (error) {
      if (current()) failures.set(key, error instanceof Error ? error.message : 'モデルの画像を表示できません。');
    } finally {
      images.length = 0;
      transferring = undefined;
      if (model.pendingImages) {
        if (templates.get(key)?.model === model) templates.delete(key);
        retire(model);
      }
    }
    if (!closed && upload === send && wanted.has(key)) notify();
  };
  // Initial validation may finish before the viewport exists. Do not wait for a
  // renderer inside ready, or schedule uploads until a live owner is bound.
  const needsWork = (key: string) => !closed && wanted.has(key) && checked.has(key) && !failures.has(key) &&
    (upload || !checked.get(key)!.needsViewport) &&
    (!templates.has(key) || Boolean(upload && templates.get(key)?.model.pendingImages));
  const scheduleDemand = () => {
    if (!resources || closed || demandQueued || preparing || demandTask) return;
    demandQueued = true; queueMicrotask(() => {
      demandQueued = false; if (closed || preparing || demandTask) return;
      demandTask = (async () => {
        for (const [key, model] of demanded) {
          if (!needsWork(key)) continue;
          const existing = templates.get(key);
          if (existing && upload) { await uploadPending(key, existing.model, upload); continue; }
          const photo = pendingPhoto?.representationId === model.representation.id && model.shape === 'render-glb' &&
            !model.proxy && checked.get(key)?.record === canonical(model.representation) ? pendingPhoto.signal : undefined;
          if (photo) pendingPhoto = undefined;
          try { const decoded = await load(model, photo); if (closed || photo?.aborted || !wanted.has(key)) { retire(decoded); continue; }
            remember(model, decoded); templates.set(key, { record: canonical(model.representation), model: decoded }); failures.delete(key);
            if (decoded.pendingImages && photo) photoTransfers.set(decoded, photo);
            if (decoded.pendingImages && upload) await uploadPending(key, decoded, upload);
            else notify();
          } catch (error) { if (!closed && !photo?.aborted) { failures.set(key, error instanceof Error ? error.message : 'モデルを読み込めません。'); notify(); } }
        }
      })().finally(() => { demandTask = null; if (!closed && [...demanded.keys()].some(needsWork)) scheduleDemand(); });
    });
  };
  const prepareOwned = async (next: readonly ReadonlyRenderModel[], publish = false) => {
    if (demandTask) await demandTask;
    if (closed || preparing) throw Error('モデルの表示準備を完了してください。');
    preparing = true; const staged = new Map<string, { record: string; model: DecodedValidationModel }>(),errors:unknown[]=[];
    if(publish && !resources)wanted=new Set(next.map(keyFor));
    const hasUncheckedPeer = (selfKey: string) => next.some(other => {
      const k = keyFor(other);
      return k !== selfKey && !checked.has(k) && !templates.has(k) && !staged.has(k);
    });
    try { for (const c of next) {
      try {
      const key = keyFor(c), record = canonical(c.representation);
      const previous = templates.get(key) ?? staged.get(key) ?? (resources ? checked.get(key) : undefined);
      if (previous) { if (previous.record !== record) throw Error('モデルの本体が一致しません。'); continue; }
      let usedProofOnly = false;
      const decoded = await load(c, undefined, () => Boolean(resources && (!wanted.has(key) || hasUncheckedPeer(key))), () => { usedProofOnly = true; }); remember(c, decoded);
      const laterCanonical = resources && (decoded.raster?.cpuBytes || decoded.proxy?.raster?.cpuBytes) && next.some(other => !checked.has(keyFor(other)));
      if (resources && (usedProofOnly || !wanted.has(key) || laterCanonical)) { retire(decoded); failures.delete(key); continue; }
      staged.set(key, { record, model:decoded });
      if (closed) throw Error('画面を閉じました。');
      if(publish){templates.set(key,staged.get(key)!);staged.delete(key);failures.delete(key);notify();}
      }catch(error){if(!publish||closed)throw error;failures.set(keyFor(c),error instanceof Error?error.message:'モデルを読み込めません。');errors.push(error);notify();}
    }
      for (const [key, item] of staged) {templates.set(key, item);failures.delete(key);}
      if (!resources) wanted=new Set(next.map(keyFor));
      collect();
      if(errors.length)throw new AggregateError(errors,'一部のモデルを読み込めません。記録と原本は保持しています。');
    } catch (error) { for (const item of staged.values()) retire(item.model); throw error; }
    finally { preparing = false; scheduleDemand(); }
  };
  const prepare = (next: readonly ReadonlyRenderModel[], publish = false) => {
    const work = prepareOwned(next, publish); preparations.add(work);
    return work.finally(() => preparations.delete(work));
  };
  const supportedClass=(material:THREE.Material,source:MeshMaterialSource|undefined|null,c:ValidationModelClosure|ReadonlyRenderModel)=>
    source?.lighting==='unlit'?material instanceof THREE.MeshBasicMaterial:
      material instanceof THREE.MeshStandardMaterial||meshSourceFormat(c.representation.formatProfile)==='obj'&&material instanceof THREE.MeshPhongMaterial;
  const validate = (c: ValidationModelClosure | ReadonlyRenderModel, effects: ValidationMaterialEffects = {}) => {
    const item = checked.get(keyFor(c)), slots = validationMaterialSlots(c);
    if (closed || !item || item.record !== canonical(c.representation)) throw Error('保存したモデルの表示本体を再確認してください。');
    if (Object.keys(effects).some(id => !slots.some(s => s.target.logicalMaterialSlotId === id))) throw Error('材質の適用先がありません。');
    if (item.point) return; // Unsupported point effects are diagnosed locally by the resident.
    for (const slot of slots) {
      const effect = effects[slot.target.logicalMaterialSlotId];
      if (effect && !('issue' in effect)) {
        // The owning Project already projects semanticProfile into display intent.
        // A source FormatProfile never determines editable metadata semantics.
        const issue = validationMaterialIssue(slot, effect, 'map2'); if (issue) throw Error(issue);
        for (const material of item.classes) if (same(material.locator, slot.locator) && !(slot.source?.lighting === 'unlit' ? material.kind === 'basic' : material.kind === 'standard' || meshSourceFormat(c.representation.formatProfile) === 'obj' && material.kind === 'phong'))
          throw Error('元の材質の設定を確認してください。');
      }
    }
  };
  const demand: NonNullable<SavedModelResidentPort['demand']> = (models, photo) => {
    demanded = new Map(models.map(input => { const model = renderModel(input); return [keyFor(model), model]; }));
    if (photo || !models.length || pendingPhoto?.signal.aborted) pendingPhoto = photo;
    wanted = new Set(demanded.keys()); collect(); scheduleDemand();
  };
  try {
    // Keep visible templates, but start background demand only after the owner can be returned.
    if (resources && initialDemand) wanted = new Set(initialDemand.map(keyFor));
    // Scheduling only: smaller admitted bodies can become usable before a large decode.
    const bytes=(model:ReadonlyRenderModel)=>{const blob=model.representation.blob;if(blob&&typeof blob==='object'&&!Array.isArray(blob)){const count=(blob as JsonObject).byteLength;if(typeof count==='number')return count;}return Number.MAX_SAFE_INTEGER;};
    const ready=prepare(progressive?[...initial].sort((a,b)=>bytes(a)-bytes(b)):initial,progressive);void ready.catch(()=>{});
    if(!progressive)await ready;
    if (resources && initialDemand) demand(initialDemand);
    return { dispose, prepare, validate, ready, isGpuOnly: (texture: THREE.Texture) => gpuOnly.has(texture),
      bindTextureUpload(send: TextureUpload) {
        upload = send;
        scheduleDemand();
        return () => { if (upload === send) upload = undefined; };
      },
      async idle() {
      if (cleanupFailure) throw cleanupFailure;
      while (preparations.size || demandTask || demandQueued) { await Promise.allSettled([...preparations, ...(demandTask ? [demandTask] : [])]); await Promise.resolve(); }
      if (cleanupFailure) throw cleanupFailure;
    }, ...(resources ? { rasterResources: resources } : {}),
      ...(resources ? { demand, retry() { for (const key of demanded.keys()) failures.delete(key); scheduleDemand(); } } : {}),
      state(input: ValidationModelClosure | ReadonlyRenderModel) {
        const key = keyFor(input), issue = failures.get(key), template = templates.get(key);
        if (issue) return { phase: 'failed' as const, issue };
        return { phase: template && !template.model.pendingImages ? 'ready' as const : 'loading' as const };
      },
      subscribe(changed:()=>void){listeners.add(changed);return()=>{listeners.delete(changed);};},
      gsPending(models:readonly (ValidationModelClosure|ReadonlyRenderModel)[]){return models.some(c=>c.representation.contentKind==='gaussianSplat'&&!templates.has(keyFor(c)));},
      gsDemand(input:ValidationModelClosure|ReadonlyRenderModel){const c=renderModel(input),item=templates.get(keyFor(c));
      if(closed||!item||item.record!==canonical(c.representation))throw Error('保存したモデルの表示本体を再確認してください。');
      return item.model.gs&&!item.model.gs.displayIssue?{count:item.model.gs.count,degree:item.model.gs.degree}:null;}, create(input: ValidationModelClosure | ReadonlyRenderModel, effects: ValidationMaterialEffects = {},smoothDisplay=false) {
      const c = renderModel(input);
      validate(c, effects);
      const item = templates.get(keyFor(c));
      if (closed || !item || item.model.pendingImages || item.record !== canonical(c.representation)) throw Error('保存したモデルの表示本体を再確認してください。');
      const retain=()=>uses.set(keyFor(c),(uses.get(keyFor(c))??0)+1),drop=()=>{const key=keyFor(c),count=(uses.get(key)??0)-1;if(count>0)uses.set(key,count);else uses.delete(key);collect();};
      if(item.model.gs){
        const asset=new THREE.Group(),object=new THREE.Group();object.matrix.copy(placementMatrix(c.representation.representationToAsset));object.matrixAutoUpdate=false;
        asset.matrix.copy(placementMatrix(c.assetToProject));asset.matrixAutoUpdate=false;asset.add(object);
        const proxy=item.model.proxy?.root.clone(true),geometries:THREE.BufferGeometry[]=[],materials:THREE.Material[]=[];
        if(proxy){proxy.traverse(node=>{if(node instanceof THREE.Mesh){node.geometry=node.geometry.clone();geometries.push(node.geometry);const material=new THREE.MeshBasicMaterial({side:THREE.DoubleSide,colorWrite:false,depthWrite:false});materials.push(material);node.material=material;node.layers.set(31);}});const placement=new THREE.Group();placement.matrix.copy(placementMatrix(c.proxy!.representationToAsset));placement.matrixAutoUpdate=false;placement.add(proxy);asset.add(placement);}
        asset.updateMatrixWorld(true);
        const release=()=>{if(!live.delete(release))return;asset.removeFromParent();for(const g of geometries)g.dispose();for(const m of materials)m.dispose();drop();};retain();live.add(release);
        return {mesh:object,asset,gs:{source:item.model.gs,object,issue:null,ready:false},...(proxy?{interaction:proxy}:{}),interactionIssue:item.model.proxyIssue??(!c.proxy?'ピン配置用モデルを追加してください。':null),dispose:release};
      }
      if (item.model.point) {
        const source = item.model.point, point = createPointSurface(source.positions, source.colors), asset = new THREE.Group(), representation = new THREE.Group();
        representation.matrix.copy(placementMatrix(c.representation.representationToAsset)); representation.matrixAutoUpdate = false;
        representation.add(point.mesh); asset.add(representation); asset.matrix.copy(placementMatrix(c.assetToProject)); asset.matrixAutoUpdate = false; asset.updateMatrixWorld(true);
        const issue = Object.keys(effects).length ? 'この点群の材質調整は表示できません。点群のデータと記録は保持しています。' : null;
        const release = () => { if (!live.delete(release)) return; asset.removeFromParent(); point.dispose();drop(); };
        retain();
        live.add(release);
        return { mesh: point.mesh, asset, points: { positions: source.positions, representationId: c.representation.id, object: point.mesh,
          project: point.project, diameter: 3, issue, configure(view: import('../domain/pointPresentation').PointViewport, diameter: number) { const localIssue = point.configure(view, diameter); this.diameter = point.diameter; if (issue) point.mesh.visible = false; this.issue = issue ?? localIssue; return this.issue; } }, dispose: release };
      }
      const root = item.model.root.clone(true), asset = new THREE.Group();
      const slots = validationMaterialSlots(c), byLocator = new Map(slots.map(s => [canonical(s.locator), s]));
      const geometries = new Map<THREE.BufferGeometry, THREE.BufferGeometry>();
      const originals = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
      let materials = new Map<THREE.Material, THREE.Material>(), materialNotices: string[] = [], gpuTextures: THREE.Texture[] = [], materialRevision = 0;
      let presentedMaterials: Map<THREE.Material, THREE.Material> | null = null;
      const disposeMaterials = (table: Map<THREE.Material, THREE.Material>) => {
        const owned = [...table.values()]; table.clear(); const errors: unknown[] = [];
        for (const material of owned) try { material.dispose(); } catch (error) { errors.push(error); }
        if (errors.length) throw new AggregateError(errors, '材質の表示資源を解放できません。');
      };
      let released = false;
      const release = () => { if (released) return; released = true; const retained=live.delete(release); asset.removeFromParent();
        const errors:unknown[]=[];const attempt=(action:()=>void)=>{try{action();}catch(error){errors.push(error);}};
        for (const g of geometries.values()) attempt(()=>g.dispose());attempt(()=>disposeMaterials(materials));
        if(presentedMaterials&&presentedMaterials!==materials)attempt(()=>disposeMaterials(presentedMaterials!));presentedMaterials=null;
        if(retained)attempt(drop);if(errors.length)throw new AggregateError(errors,'モデルの表示資源を解放できません。'); };
      try {
        root.traverse(node => { if (node instanceof THREE.Mesh) {
          if (!geometries.has(node.geometry)) geometries.set(node.geometry, node.geometry.clone());
          node.geometry = geometries.get(node.geometry)!;
          originals.set(node,node.material);
        } });
        const stageMaterials = (effects: ValidationMaterialEffects) => {
          validate(c,effects);
          const materials = new Map<THREE.Material, THREE.Material>(), materialNotices: string[] = [];
          const assignments = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
          try {
          for (const [node,originalMaterials] of originals) {
          const clone = (m: THREE.Material) => {
            if (materials.has(m)) return materials.get(m)!;
            const locator = item.model.materialLocators.get(m), slot = locator && byLocator.get(canonical(locator));
            if (!slot) throw Error('表示する面と材質の対応を確認できません。');
            const effect = effects[slot.target.logicalMaterialSlotId];
            let result = m.clone(); materials.set(m, result);
            if (effect && 'issue' in effect) result.visible = false;
            else if (effect) {
              if (!supportedClass(m,slot.source,c)) throw Error('元の材質の設定を確認してください。');
              const original=m as CoverageMaterial;
              const displayed = materialForDisplay(effect, 'map2');
              const a = displayed.appearance;
              if (a.lighting === 'unlit'&&!(m instanceof THREE.MeshBasicMaterial)) {
                const replacement = new THREE.MeshBasicMaterial({ color: original.color.clone(), map: original.map,
                  vertexColors: original.vertexColors, side: m.side, opacity: m.opacity, alphaMap: original.alphaMap, alphaTest: m.alphaTest,
                  transparent: m.transparent, toneMapped: m.toneMapped, depthTest: m.depthTest, depthWrite: m.depthWrite, visible: m.visible });
                result.dispose(); result = replacement;
                materials.set(m, result);
              }
              if (a.baseColorSrgb) (result as CoverageMaterial).color.setRGB(...a.baseColorSrgb as [number, number, number], THREE.SRGBColorSpace);
              if (a.doubleSided !== undefined) result.side = a.doubleSided ? THREE.DoubleSide : THREE.FrontSide;
              const coverage=validationMaterialCoverage(slot,displayed,'map2');
              if(coverage?.kind==='smoothBlend'){
                if(smoothDisplay)patchSmoothCoverage(result as CoverageMaterial,{opacity:coverage.opacity,...(coverage.chroma?{chroma:coverage.chroma}:{}),
                  ...(slot.source?.coverage.kind==='mask'?{sourceMask:{opacity:original.opacity,cutoff:slot.source.coverage.alphaCutoff}}:{}),...(slot.source?.coverage.kind==='blend'?{sourceBlendOpacity:original.opacity}:{})});
                else{result.visible=false;materialNotices.push(`${slot.name}：${smoothMaterialDisplayNotice}`);}}
              else if(coverage?.kind==='opaque') {result.opacity=1;result.alphaTest=0;result.transparent=false;result.depthWrite=true;}
              else if(coverage?.kind==='mask')patchBinaryMask(result as CoverageMaterial,
                {opacity:coverage.opacity,cutoff:coverage.cutoff!,...(coverage.chroma?{chroma:coverage.chroma}:{}),
                  ...(slot.source?.coverage.kind==='mask'?{sourceMask:{opacity:original.opacity,cutoff:slot.source.coverage.alphaCutoff}}:{}),
                  ...(slot.source?.coverage.kind==='blend'?{sourceBlendOpacity:original.opacity}:{})});

            }else if(slot.source){
              if(!supportedClass(m,slot.source,c))throw Error('元の材質の設定を確認してください。');
              if(slot.source.coverage.kind==='blend'){if(smoothDisplay)patchSmoothCoverage(result as CoverageMaterial,{opacity:1,sourceBlendOpacity:m.opacity});else{result.visible=false;materialNotices.push(`${slot.name}：${smoothMaterialDisplayNotice}`);}}
              else if(slot.source.coverage.kind==='mask')patchBinaryMask(result as CoverageMaterial,{opacity:1,cutoff:.5,sourceMask:{opacity:m.opacity,cutoff:slot.source.coverage.alphaCutoff}});
              else {result.opacity=1;result.alphaTest=0;result.transparent=false;result.depthWrite=true;}
            }
            applyVirtualMap(result);
            return result;
          };
          assignments.set(node,Array.isArray(originalMaterials) ? originalMaterials.map(clone) : clone(originalMaterials));
          }
          const textures = new Set<THREE.Texture>();
          for (const material of materials.values()) for (const field of Object.values(material)) if (field instanceof THREE.Texture) textures.add(field);
          return { materials, materialNotices, assignments, textures: [...textures] };
          } catch (error) { for (const material of materials.values()) material.dispose(); throw error; }
        };
        const setMaterialEffects = (next: ValidationMaterialEffects, admitTextures: (textures: readonly THREE.Texture[]) => void) => {
          if (closed || released) throw Error('表示するモデルは既に閉じています。');
          const revision = materialRevision, staged = stageMaterials(next); let committed = false;
          try {
            admitTextures(staged.textures);
            if (closed || released || revision !== materialRevision) throw Error('表示するモデルが更新されています。');
            for (const [node, material] of staged.assignments) node.material = material;
            const previous = materials; materials = staged.materials; materialNotices = staged.materialNotices; gpuTextures = staged.textures;
            materialRevision++; committed = true;
            // Keep only the last actually presented table; never queue intermediate drag states.
            if(previous!==presentedMaterials)disposeMaterials(previous);
          } finally { if (!committed) for (const material of staged.materials.values()) material.dispose(); }
        };
        const materialFrameSeen = () => {
          if(closed||released)return;
          const previous=presentedMaterials;presentedMaterials=materials;
          if(previous&&previous!==materials)disposeMaterials(previous);
        };
        setMaterialEffects(effects,() => {});
        const representation = new THREE.Group(); representation.matrix.copy(placementMatrix(c.representation.representationToAsset)); representation.matrixAutoUpdate = false;
        representation.add(root); asset.add(representation);
        asset.matrix.copy(placementMatrix(c.assetToProject)); asset.matrixAutoUpdate = false; asset.updateMatrixWorld(true);
        retain();live.add(release); return { mesh: root, asset,get materialNotices(){return materialNotices;},get gpuTextures(){return gpuTextures;},setMaterialEffects,materialFrameSeen, dispose: release };
      } catch (error) { release(); throw error; }
    } };
  } catch (error) { dispose(); throw error; }
}
import { nativeSpatialModelBounds } from '../projectFiles/nativeSpatial';
