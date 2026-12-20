import * as THREE from 'three-compat-180';
import { hashOwnedBytes } from '../nativeGs/sha256';
import type { JsonObject } from '../domain/values';
import { decodeCheckedValidationPng, inspectValidationPng, pngStructure, type PngDecoder } from './png';
import { decodeCheckedValidationJpeg, inspectValidationJpeg, jpegStructure, type JpegDecoder } from './jpeg';
import { rasterBytes, type ModelRasterFacts } from '../viewer/rasterResources';
import { inspectGlbMaterials } from './glbMaterials';
import { checkFileLimits, fileError, fileLimitError, fileFields, fileInteger, fileList, fileObject, fileVector, limitedJson, type FileValidationLimits } from './validation';

const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

export interface ValidatedGlb {
  readonly kind?: 'glb';
  readonly jpeg?: true;
  readonly bytes: Uint8Array;
  readonly bounds: { min: number[]; max: number[] };
  readonly materials: readonly JsonObject[];
  readonly surfaceRanges: readonly JsonObject[];
  readonly occurrences?: readonly { nodeIndex: number; primitiveIndex: number; materialIndex: number | null; slotIndex: number }[];
  readonly raster?: ModelRasterFacts;
}
/** Own container checks: legacy parseGlb accepts duplicate/truncated chunks and is not admission. */
export function validationGlbParts(bytes: Uint8Array, limits: FileValidationLimits) {
  checkFileLimits(limits);
  if (bytes.length < 28 || bytes.length > limits.maxFileBytes) return fileError('GLBの大きさが不正か、この検証の上限を超えています。');
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (v.getUint32(0, true) !== 0x46546c67 || v.getUint32(4, true) !== 2 || v.getUint32(8, true) !== bytes.length)
    return fileError('GLB 2.0のファイルを選択してください。');
  const size = v.getUint32(12, true), binOffset = 20 + size;
  if (v.getUint32(16, true) !== 0x4e4f534a || size % 4 || binOffset + 8 > bytes.length || v.getUint32(binOffset + 4, true) !== 0x004e4942)
    return fileError('GLBのJSONまたは本体が不足しています。');
  const binSize = v.getUint32(binOffset, true);
  if (binSize % 4 || binOffset + 8 + binSize !== bytes.length) return fileError('GLBの本体サイズが一致しません。');
  return { json: limitedJson(bytes.subarray(20, binOffset), limits), bin: bytes.subarray(binOffset + 8) };
}

export type TextureInspection = RestoredTextureChecks | 'structure';
type CheckedTexture = { jpeg: true; structure: ReturnType<typeof jpegStructure> } | { jpeg: false; structure: ReturnType<typeof pngStructure> };

/** One fresh backup initialization, after the saved GLB has been fully read and verified.
 * Only remember completed native dimension checks. Never retain encoded or decoded pixels. */
export class RestoredTextureChecks {
  readonly #passed = new Set<string>();
  constructor(private readonly png?: PngDecoder, private readonly jpeg?: JpegDecoder) {}

  async check(body: Uint8Array, checked: CheckedTexture) {
    const { width, height } = checked.structure;
    // Subview of our owned GLB. Hash only this texture, without copying the model.
    const key = this.#passed.size < 64 && body.buffer instanceof ArrayBuffer
      ? [checked.jpeg, width, height, body.byteLength, await hashOwnedBytes(new Uint8Array(body.buffer, body.byteOffset, body.byteLength))].join('/')
      : undefined;
    if (key && this.#passed.has(key)) return;
    if (checked.jpeg) await decodeCheckedValidationJpeg(body, checked.structure, 'glb-texture', this.jpeg);
    else await decodeCheckedValidationPng(body, checked.structure, this.png);
    if (key) this.#passed.add(key);
  }
}

/** Static core geometry/material facts from actual bytes; no file-name or fixture authority. */
export async function inspectValidationGlb(input: Uint8Array, limits: FileValidationLimits, decodePng?: PngDecoder,
  _jpeg?: JpegDecoder, signal?: AbortSignal, restored?: TextureInspection): Promise<ValidatedGlb> {
  return inspectGlb(input, limits, decodePng, undefined, false, signal, restored);
}
/** Explicit additive profile; never an old-profile-refusal fallback. */
export async function inspectValidationJpegGlb(input: Uint8Array, limits: FileValidationLimits, decodePng?: PngDecoder, decodeJpeg?: JpegDecoder, signal?: AbortSignal, restored?: TextureInspection): Promise<ValidatedGlb> {
  if (!validationGlbUsesJpeg(input, limits)) return fileError('JPEGモデルの形式が一致しません。');
  return { ...await inspectGlb(input, limits, decodePng, decodeJpeg, true, signal, restored), jpeg: true };
}
export function validationGlbUsesJpeg(input: Uint8Array, limits: FileValidationLimits): boolean {
  const { json } = validationGlbParts(input, limits);
  return fileList(json.images ?? [], limits.maxItems).some(raw => fileObject(raw).mimeType === 'image/jpeg');
}
export function inspectFreshValidationGlb(input: Uint8Array, limits: FileValidationLimits, png?: PngDecoder, jpeg?: JpegDecoder, restored?: TextureInspection): Promise<ValidatedGlb> {
  checkFileLimits(limits);
  if (input.length > limits.maxFileBytes) return fileError('GLBがこの検証の上限を超えています。');
  return inspectOwnedRestoreGlb(input.slice(), limits, png, jpeg, undefined, restored);
}
/** Internal, exclusive snapshot. The caller must own every byte for the whole inspection. */
export function inspectOwnedRestoreGlb(bytes: Uint8Array<ArrayBuffer>, limits: FileValidationLimits, png?: PngDecoder,
  jpeg?: JpegDecoder, expectedJpeg?: boolean, restored?: TextureInspection, signal?: AbortSignal): Promise<ValidatedGlb> {
  signal?.throwIfAborted();
  const { json: j, bin } = validationGlbParts(bytes, limits);
  const usesJpeg = fileList(j.images ?? [], limits.maxItems).some(raw => fileObject(raw).mimeType === 'image/jpeg');
  if (expectedJpeg !== undefined && usesJpeg !== expectedJpeg) return fileError('モデルの画像形式が一致しません。');
  return inspectStaticMeshDocument(j, bin, limits, png, jpeg, usesJpeg, signal, restored).then(doc => ({ bytes, ...doc, ...(usesJpeg ? { jpeg: true as const } : {}) }));
}
async function inspectGlb(input: Uint8Array, limits: FileValidationLimits, decodePng?: PngDecoder, decodeJpeg?: JpegDecoder, jpeg = false, signal?: AbortSignal, restored?: TextureInspection): Promise<ValidatedGlb> {
  checkFileLimits(limits);
  if (input.length > limits.maxFileBytes) return fileError('GLBがこの検証の上限を超えています。');
  const bytes = input.slice(), { json: j, bin } = validationGlbParts(bytes, limits);
  return {bytes,...await inspectStaticMeshDocument(j,bin,limits,decodePng,decodeJpeg,jpeg,signal,restored)};
}
/** Shared static facts only. Container/resource adapters must validate their own original input. */
export async function inspectStaticMeshDocument(j:Record<string,unknown>,bin:Uint8Array,limits:FileValidationLimits,decodePng?:PngDecoder,decodeJpeg?:JpegDecoder,jpeg=false,signal?:AbortSignal,restored?:TextureInspection):Promise<Omit<ValidatedGlb,'bytes'>> {
  const max=limits.maxItems;
  fileFields(j, ['asset', 'scene', 'scenes', 'nodes', 'meshes', 'buffers', 'bufferViews', 'accessors', 'materials', 'textures', 'images', 'samplers', 'extensionsUsed', 'extensionsRequired']);
  const asset = fileObject(j.asset); fileFields(asset, ['version', 'minVersion', 'generator', 'copyright']);
  if (asset.version !== '2.0' || asset.minVersion !== undefined && asset.minVersion !== '2.0') return fileError('GLBのバージョンが未対応です。');
  const usedExtensions = fileList(j.extensionsUsed ?? [], max), required = fileList(j.extensionsRequired ?? [], max);
  if ([...usedExtensions, ...required].some(e => e !== 'KHR_materials_unlit') || required.some(e => !usedExtensions.includes(e)))
    return fileError('このGLB拡張にはまだ対応していません。');
  const buffers = fileList(j.buffers, 1); if (buffers.length !== 1) return fileError('GLB内の本体を確認してください。');
  const buffer = fileObject(buffers[0]); fileFields(buffer, ['byteLength']); const byteLength = fileInteger(buffer.byteLength);
  if (!byteLength || byteLength > bin.length || bin.length - byteLength > 3 || bin.subarray(byteLength).some(n => n !== 0)) return fileError('GLBの本体サイズが一致しません。');
  const views = fileList(j.bufferViews, max).map(raw => {
    const v = fileObject(raw); fileFields(v, ['buffer', 'byteOffset', 'byteLength', 'byteStride', 'target']);
    const offset = fileInteger(v.byteOffset ?? 0), length = fileInteger(v.byteLength), stride = fileInteger(v.byteStride ?? 0);
    if (v.buffer !== 0 || !length || offset + length > byteLength || stride && (stride < 4 || stride > 252 || stride % 4) ||
      v.target !== undefined && ![34962, 34963].includes(fileInteger(v.target))) return fileError('GLBのデータ範囲が不正です。');
    return { offset, length, stride };
  });
  let work = 0;
  const charge = (count: number) => { work += count; if (!Number.isSafeInteger(work) || work > limits.maxValues) fileError('モデルの検査量がこの検証の上限を超えています。'); };
  const components: Record<number, { bytes: number; read(v: DataView, offset: number): number }> = {
    5120: { bytes: 1, read: (v, o) => v.getInt8(o) }, 5121: { bytes: 1, read: (v, o) => v.getUint8(o) },
    5122: { bytes: 2, read: (v, o) => v.getInt16(o, true) }, 5123: { bytes: 2, read: (v, o) => v.getUint16(o, true) },
    5125: { bytes: 4, read: (v, o) => v.getUint32(o, true) }, 5126: { bytes: 4, read: (v, o) => v.getFloat32(o, true) },
  };
  const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
  const accessors = fileList(j.accessors, max).map(raw => {
    const a = fileObject(raw); fileFields(a, ['bufferView', 'byteOffset', 'componentType', 'count', 'type', 'normalized', 'min', 'max']);
    const view = views[fileInteger(a.bufferView)], componentType = fileInteger(a.componentType), c = components[componentType];
    const dimension = ({ SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 } as Record<string, number>)[String(a.type)];
    if (!view || !c || !dimension || a.normalized !== undefined && typeof a.normalized !== 'boolean' || a.normalized === true && ![5120, 5121, 5122, 5123].includes(componentType))
      return fileError('このアクセサー形式には対応していません。');
    const offset = fileInteger(a.byteOffset ?? 0), count = fileInteger(a.count), width = c.bytes * dimension, stride = view.stride || width;
    if (!count || offset % c.bytes || (view.offset + offset) % c.bytes || stride < width || offset + (count - 1) * stride + width > view.length)
      return fileError('頂点データの範囲が不正です。');
    charge(count * dimension);
    const byteBase = view.offset + offset;
    const min = Array(dimension).fill(Infinity) as number[], maxValues = Array(dimension).fill(-Infinity) as number[];
    const total = count * dimension, bufOffset = bin.byteOffset + byteBase;
    const aligned = LITTLE_ENDIAN && stride === width && bufOffset % c.bytes === 0;
    let f32: Float32Array | null = null;
    if (aligned && componentType === 5126) {
      f32 = new Float32Array(bin.buffer, bufOffset, total);
      for (let i = 0; i < total; ) for (let axis = 0; axis < dimension; axis++, i++) {
        const rawVal = f32[i]!; if (!Number.isFinite(rawVal)) fileError('ファイル内の数値が不正です。');
        const n = rawVal || 0; if (n < min[axis]!) min[axis] = n; if (n > maxValues[axis]!) maxValues[axis] = n;
      }
    } else if (aligned && componentType === 5123) {
      const arr = new Uint16Array(bin.buffer, bufOffset, total);
      for (let i = 0; i < total; ) for (let axis = 0; axis < dimension; axis++, i++) {
        const n = arr[i]!; if (n < min[axis]!) min[axis] = n; if (n > maxValues[axis]!) maxValues[axis] = n;
      }
    } else if (aligned && componentType === 5125) {
      const arr = new Uint32Array(bin.buffer, bufOffset, total);
      for (let i = 0; i < total; ) for (let axis = 0; axis < dimension; axis++, i++) {
        const n = arr[i]!; if (n < min[axis]!) min[axis] = n; if (n > maxValues[axis]!) maxValues[axis] = n;
      }
    } else if (aligned && componentType === 5121) {
      const arr = new Uint8Array(bin.buffer, bufOffset, total);
      for (let i = 0; i < total; ) for (let axis = 0; axis < dimension; axis++, i++) {
        const n = arr[i]!; if (n < min[axis]!) min[axis] = n; if (n > maxValues[axis]!) maxValues[axis] = n;
      }
    } else if (aligned && (componentType === 5120 || componentType === 5122)) {
      const arr = componentType === 5120 ? new Int8Array(bin.buffer, bufOffset, total) : new Int16Array(bin.buffer, bufOffset, total);
      for (let i = 0; i < total; ) for (let axis = 0; axis < dimension; axis++, i++) {
        const n = arr[i]!; if (n < min[axis]!) min[axis] = n; if (n > maxValues[axis]!) maxValues[axis] = n;
      }
    } else {
      for (let i = 0; i < count; i++) {
        const rowBase = byteBase + i * stride;
        for (let axis = 0; axis < dimension; axis++) {
          const rawVal = c.read(data, rowBase + axis * c.bytes);
          if (!Number.isFinite(rawVal)) fileError('ファイル内の数値が不正です。');
          const n = rawVal || 0; if (n < min[axis]!) min[axis] = n; if (n > maxValues[axis]!) maxValues[axis] = n;
        }
      }
    }
    const read = (index: number, axis: number) => c.read(data, byteBase + index * stride + axis * c.bytes);
    for (const [key, actual] of [['min', min], ['max', maxValues]] as const) if (a[key] !== undefined) {
      const declared = fileVector(a[key], dimension);
      if (declared.some((n, i) => Math.abs(n - actual[i]!) > 1e-6 * Math.max(1, Math.abs(n), Math.abs(actual[i]!)))) fileError('頂点データと宣言された範囲が一致しません。');
    }
    return { count, dimension, componentType, normalized: a.normalized === true, maxValues, f32: componentType === 5126 && dimension === 3 ? f32 : null, read };
  });
  const { materials, usedUVs } = inspectGlbMaterials(j, max);
  const images = fileList(j.images ?? [], max);
  const imageBodies = images.map(raw => {
    const image = fileObject(raw); fileFields(image, ['bufferView', 'mimeType']);
    const view = views[fileInteger(image.bufferView)];
    if (!view || view.stride || image.mimeType !== 'image/png' && !(jpeg && image.mimeType === 'image/jpeg')) return fileError('内蔵画像の形式にはまだ対応していません。');
    return { body: bin.subarray(view.offset, view.offset + view.length), jpeg: image.mimeType === 'image/jpeg' };
  });
  let raster: ModelRasterFacts | undefined;
  let structures: CheckedTexture[] | undefined;
  if (limits.maxModelImagePixels !== undefined) {
    let pixels = 0;
    structures = imageBodies.map(image => image.jpeg
      ? { jpeg: true as const, structure: jpegStructure(image.body, limits, 'glb-texture') }
      : { jpeg: false as const, structure: pngStructure(image.body, limits) });
    const shapes = structures.map(({ structure }) => {
      pixels += structure.width * structure.height;
      if (!Number.isSafeInteger(pixels) || pixels > limits.maxModelImagePixels!) fileLimitError('モデル内画像の合計画素数', pixels, limits.maxModelImagePixels!, '画素');
      return { width: structure.width, height: structure.height };
    });
    const multiplicity = shapes.map(() => 0); let gpuBytes = 0;
    for (const raw of fileList(j.textures ?? [], max)) {
      const source = fileInteger(fileObject(raw).source), shape = shapes[source];
      if (!shape) return fileError('テクスチャの元画像がありません。');
      multiplicity[source] = multiplicity[source]! + 1; gpuBytes += rasterBytes(shape.width, shape.height, true);
      if (!Number.isSafeInteger(gpuBytes)) return fileError('テクスチャの大きさが不正です。');
    }
    const cpuBytes = shapes.reduce((n, image, index) => n + rasterBytes(image.width, image.height) * Math.max(1, multiplicity[index]!), 0);
    if (!Number.isSafeInteger(cpuBytes)) return fileError('画像の大きさが不正です。');
    raster = { images: shapes, maximumEdge: shapes.reduce((n, i) => Math.max(n, i.width, i.height), 0), cpuBytes, gpuBytes };
  }
  for (let i = 0; i < imageBodies.length; i++) {
    signal?.throwIfAborted();
    const image = imageBodies[i]!, checked = structures?.[i];
    if (restored === 'structure') {
      // With the aggregate budget, every structure and charge was already checked above.
      if (!checked) {
        const shape = image.jpeg ? jpegStructure(image.body, limits, 'glb-texture') : pngStructure(image.body, limits);
        charge(shape.width * shape.height);
      }
      continue;
    }
    if (restored && checked && !signal) {
      await restored.check(image.body, checked);
      continue;
    }
    const dimensions = checked
      ? (checked.jpeg ? await decodeCheckedValidationJpeg(image.body, checked.structure, 'glb-texture', decodeJpeg, signal)
        : await decodeCheckedValidationPng(image.body, checked.structure, decodePng, signal))
      : (image.jpeg ? await inspectValidationJpeg(image.body, limits, 'glb-texture', decodeJpeg, signal)
        : await inspectValidationPng(image.body, limits, decodePng, signal));
    if (limits.maxModelImagePixels === undefined) charge(dimensions.width * dimensions.height);
  }
  let implicitMaterial = false;
  signal?.throwIfAborted();
  const meshes = fileList(j.meshes, max).map(raw => {
    const m = fileObject(raw); fileFields(m, ['primitives']);
    const primitives = fileList(m.primitives, max); if (!primitives.length) return fileError('モデルに面がありません。');
    return primitives.map(raw => {
      const p = fileObject(raw); fileFields(p, ['attributes', 'indices', 'material', 'mode']);
      if ((p.mode ?? 4) !== 4) return fileError('この検証版は三角形のMeshのみ対応しています。');
      const attrs = fileObject(p.attributes); fileFields(attrs, ['POSITION', 'NORMAL', 'TANGENT', 'TEXCOORD_0', 'TEXCOORD_1', 'COLOR_0']);
      const positions = accessors[fileInteger(attrs.POSITION)];
      if (!positions || positions.dimension !== 3 || positions.componentType !== 5126 || positions.normalized) return fileError('頂点座標が不正です。');
      for (const [key, rawIndex] of Object.entries(attrs)) {
        const a = accessors[fileInteger(rawIndex)], dims = key === 'POSITION' || key === 'NORMAL' ? [3] : key === 'TANGENT' ? [4] : key === 'COLOR_0' ? [3, 4] : [2];
        if (!a || a.count !== positions.count || !dims.includes(a.dimension) ||
          (key === 'POSITION' || key === 'NORMAL' || key === 'TANGENT' ? a.componentType !== 5126 || a.normalized :
            a.componentType !== 5126 && !([5121, 5123].includes(a.componentType) && a.normalized))) return fileError('頂点属性が不正です。');
      }
      let count = positions.count;
      if (p.indices !== undefined) {
        const a = accessors[fileInteger(p.indices)];
        if (!a || a.dimension !== 1 || ![5121, 5123, 5125].includes(a.componentType) || a.normalized) return fileError('面の参照が不正です。');
        charge(a.count);
        if (a.maxValues[0]! >= positions.count) return fileError('面が存在しない頂点を参照しています。');
        count = a.count;
      }
      if (!count || count % 3) return fileError('三角形の頂点数が不正です。');
      const material = p.material === undefined ? undefined : fileInteger(p.material);
      if (material !== undefined && !materials[material]) return fileError('面のマテリアルがありません。');
      if (material === undefined) implicitMaterial = true;
      if (usedUVs(material).some(n => attrs[`TEXCOORD_${n}`] === undefined)) return fileError('テクスチャ用のUV座標がありません。');
      return { positions, triangleCount: count / 3 };
    });
  });
  const nodes = fileList(j.nodes, max).map(raw => {
    const n = fileObject(raw); fileFields(n, ['mesh', 'children', 'matrix', 'translation', 'rotation', 'scale']);
    const mesh = n.mesh === undefined ? undefined : fileInteger(n.mesh); if (mesh !== undefined && !meshes[mesh]) return fileError('ノードのモデル参照が不正です。');
    const matrix = new THREE.Matrix4();
    if (n.matrix !== undefined) {
      if (['translation', 'rotation', 'scale'].some(k => n[k] !== undefined)) return fileError('ノードの変換が重複しています。');
      matrix.fromArray(fileVector(n.matrix, 16));
      if (matrix.elements[3] !== 0 || matrix.elements[7] !== 0 || matrix.elements[11] !== 0 || matrix.elements[15] !== 1) return fileError('ノードの行列が不正です。');
      const t = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3(); matrix.decompose(t, q, s);
      const rendered = new THREE.Matrix4().compose(t, q, s);
      if (rendered.elements.some((v, i) => !Number.isFinite(v) || Math.abs(v - matrix.elements[i]!) > 1e-10 * Math.max(1, Math.abs(v))))
        return fileError('この行列は表示時に形状を維持できません。変換を適用して書き出してください。');
      matrix.copy(rendered);
    } else {
      const t = fileVector(n.translation ?? [0, 0, 0], 3), q = fileVector(n.rotation ?? [0, 0, 0, 1], 4), s = fileVector(n.scale ?? [1, 1, 1], 3);
      if (Math.abs(q.reduce((sum, v) => sum + v * v, 0) - 1) > 1e-6) return fileError('ノードの回転が不正です。');
      matrix.compose(new THREE.Vector3().fromArray(t), new THREE.Quaternion().fromArray(q), new THREE.Vector3().fromArray(s));
    }
    const children = fileList(n.children ?? [], max).map(v => fileInteger(v));
    if (new Set(children).size !== children.length) return fileError('ノード参照が重複しています。');
    return { mesh, matrix, children };
  });
  const parent = new Set<number>();
  for (const node of nodes) for (const child of node.children) {
    if (!nodes[child] || parent.has(child)) return fileError('ノードの親が不正または重複しています。'); parent.add(child);
  }
  const scenes = fileList(j.scenes, max).map(raw => { const s = fileObject(raw); fileFields(s, ['nodes']); return fileList(s.nodes ?? [], max).map(v => fileInteger(v)); });
  const scene = j.scene === undefined ? scenes.length === 1 ? 0 : fileError('GLB内で開始シーンを指定してください。') : fileInteger(j.scene);
  if (!scenes[scene]) return fileError('開始シーンがありません。');
  const box = new THREE.Box3(), point = new THREE.Vector3(), surfaceRanges: JsonObject[] = [], seen = new Set<number>();
  const visit = (id: number, parentMatrix: THREE.Matrix4, depth: number) => {
    if (depth > 256 || seen.has(id) || !nodes[id]) return fileError('ノードが循環しているか、参照が不正です。');
    seen.add(id); const n = nodes[id]!, world = parentMatrix.clone().multiply(n.matrix);
    if (world.elements.some(v => !Number.isFinite(v))) return fileError('モデルの座標が大きすぎます。');
    const e = world.elements;
    const e0 = e[0]!, e1 = e[1]!, e2 = e[2]!, e3 = e[3]!, e4 = e[4]!, e5 = e[5]!, e6 = e[6]!, e7 = e[7]!,
      e8 = e[8]!, e9 = e[9]!, e10 = e[10]!, e11 = e[11]!, e12 = e[12]!, e13 = e[13]!, e14 = e[14]!, e15 = e[15]!;
    for (const [primitiveIndex, p] of (n.mesh === undefined ? [] : meshes[n.mesh]!).entries()) {
      const pos = p.positions, posCount = pos.count, f32 = pos.f32;
      charge(posCount * 3);
      let minX = Infinity, minY = Infinity, minZ = Infinity, maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      if (f32) {
        for (let i = 0, j = 0; i < posCount; i++, j += 3) {
          const x = f32[j]!, y = f32[j + 1]!, z = f32[j + 2]!;
          const w = 1 / (e3 * x + e7 * y + e11 * z + e15);
          const tx = (e0 * x + e4 * y + e8 * z + e12) * w, ty = (e1 * x + e5 * y + e9 * z + e13) * w, tz = (e2 * x + e6 * y + e10 * z + e14) * w;
          if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) return fileError('モデルの座標が大きすぎます。');
          if (tx < minX) minX = tx; if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty; if (ty > maxY) maxY = ty;
          if (tz < minZ) minZ = tz; if (tz > maxZ) maxZ = tz;
        }
      } else {
        for (let i = 0; i < posCount; i++) {
          const x = pos.read(i, 0), y = pos.read(i, 1), z = pos.read(i, 2);
          const w = 1 / (e3 * x + e7 * y + e11 * z + e15);
          const tx = (e0 * x + e4 * y + e8 * z + e12) * w, ty = (e1 * x + e5 * y + e9 * z + e13) * w, tz = (e2 * x + e6 * y + e10 * z + e14) * w;
          if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) return fileError('モデルの座標が大きすぎます。');
          if (tx < minX) minX = tx; if (tx > maxX) maxX = tx;
          if (ty < minY) minY = ty; if (ty > maxY) maxY = ty;
          if (tz < minZ) minZ = tz; if (tz > maxZ) maxZ = tz;
        }
      }
      box.expandByPoint(point.set(minX, minY, minZ));
      box.expandByPoint(point.set(maxX, maxY, maxZ));
      surfaceRanges.push({ kind: 'meshTriangle', nodeIndex: id, primitiveIndex, count: p.triangleCount });
    }
    n.children.forEach(child => visit(child, world, depth + 1));
  };
  for (const roots of scenes) if (new Set(roots).size !== roots.length || roots.some(id => !nodes[id] || parent.has(id))) return fileError('シーンのノード参照が不正です。');
  // Validate unused node trees too; they remain original content, not an ignored loophole.
  const state = new Uint8Array(nodes.length);
  const check = (id: number, depth: number) => { if (state[id] === 2) return; if (depth > 256 || state[id] === 1) return fileError('ノードが循環しています。');
    state[id] = 1; nodes[id]!.children.forEach(child => check(child, depth + 1)); state[id] = 2; };
  nodes.forEach((_, id) => check(id, 0));
  scenes[scene]!.forEach(id => visit(id, new THREE.Matrix4(), 0));
  if (!surfaceRanges.length || box.isEmpty()) return fileError('開始シーンに表示できる面がありません。');
  if (implicitMaterial) materials.push({ sourceLocator: { kind: 'representationMaterial', slotIndex: 0 },
    sourceSemantics: { coverage: { kind: 'opaque' }, optics: 'surface', lighting: 'lit', doubleSided: false } });
  return { bounds: { min: box.min.toArray().map(n => n || 0), max: box.max.toArray().map(n => n || 0) }, materials, surfaceRanges, ...(raster ? { raster } : {}) };
}
