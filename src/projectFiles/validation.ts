import { parseJsonWithoutDuplicateMembers } from '../core/json';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import type { MetadataLimits } from '../projectMetadata/format';
import { digest } from '../projectMetadata/persistence';

/** Development execution budgets, supplied by the host; not product guarantees. */
export interface FileValidationLimits {
  readonly maxFileBytes: number; readonly maxJsonBytes: number; readonly maxItems: number;
  readonly maxValues: number; readonly maxPixels: number;
  readonly maxStaticPixels?: number; readonly maxModelImagePixels?: number;
  readonly jpegScanBytesPerByte?: number; readonly jpegScanAllowanceBytes?: number;
}
export const desktopStaticRasterLimits = Object.freeze({ maxStaticPixels: 8192 * 8192, maxModelImagePixels: 3 * 8192 * 8192,
  jpegScanBytesPerByte: 2, jpegScanAllowanceBytes: 65536 });
/** Execution policy supplied by a composition root; never a source/profile declaration. */
export interface ProjectFilePolicy {
  readonly nonGs: FileValidationLimits;
  readonly gs: FileValidationLimits;
  readonly projectBodyBytes: number;
}
export type ProjectFilePolicyInput = FileValidationLimits | ProjectFilePolicy;
export function projectFilePolicy(input: ProjectFilePolicyInput): ProjectFilePolicy {
  const p = 'nonGs' in input ? input : { nonGs: input, gs: input, projectBodyBytes: input.maxFileBytes };
  checkFileLimits(p.nonGs); checkFileLimits(p.gs);
  if (!Number.isSafeInteger(p.projectBodyBytes) || p.projectBodyBytes <= 0) fileError('検査の上限を確認してください。');
  return Object.freeze({ nonGs: Object.freeze({ ...p.nonGs }), gs: Object.freeze({ ...p.gs }), projectBodyBytes: p.projectBodyBytes });
}
export class FileReadError extends Error {
  constructor(detail:string,readonly reason:'input'|'limit'|'unsupported'|'decode'='input',readonly limit?:{subject:string;actual:number;maximum:number;unit:string}) {
    super(`読み込めません。${detail} 元のファイルは変更していません。`);this.name='FileReadError';
  }
}
export const fileError = (detail: string,reason:FileReadError['reason']='input'): never => { throw new FileReadError(detail,reason); };
/** Actual execution-budget refusal, distinct from an invalid codestream. */
export const fileLimitError=(subject:string,actual:number,maximum:number,unit:string):never=>{
  throw new FileReadError(`${subject}が上限を超えています（${actual.toLocaleString('ja-JP')}${unit}／上限${maximum.toLocaleString('ja-JP')}${unit}）。`,'limit',{subject,actual,maximum,unit});
};
export function checkFileLimits(limits: FileValidationLimits): void {
  for (const n of Object.values(limits)) if (!Number.isSafeInteger(n) || n <= 0) fileError('検査の上限を確認してください。');
  const optional = [limits.maxStaticPixels, limits.maxModelImagePixels, limits.jpegScanBytesPerByte, limits.jpegScanAllowanceBytes];
  if (optional.some(n => n !== undefined) && optional.some(n => n === undefined)) fileError('静止画像の検査条件が不足しています。');
}
export function fileObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fileError('ファイルの構造を確認してください。');
  return value as Record<string, unknown>;
}
export function fileList(value: unknown, max: number): unknown[] {
  if (!Array.isArray(value) || value.length > max) return fileError('項目数またはファイルの構造を確認してください。');
  return value;
}
export function fileInteger(value: unknown, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
    return fileError('ファイル内の参照または大きさが不正です。');
  return value || 0;
}
export function fileNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fileError('ファイル内の数値が不正です。');
  return value || 0;
}
export function fileFields(value: Record<string, unknown>, fields: readonly string[]): void {
  if (Object.keys(value).some(k => ![...fields, 'name', 'extras'].includes(k))) fileError('この検証版では未対応のデータが含まれています。');
  if (value.name !== undefined && typeof value.name !== 'string') fileError('ファイル内の名前が不正です。');
}
export function fileVector(value: unknown, length: number): number[] {
  const values = fileList(value, length); if (values.length !== length) return fileError('座標の要素数が不正です。');
  return values.map(fileNumber);
}
export function limitedJson(bytes: Uint8Array, limits: FileValidationLimits): Record<string, unknown> {
  if (bytes.length > limits.maxJsonBytes) return fileError('モデル情報がこの検証の上限を超えています。');
  try {
    const input = parseJsonWithoutDuplicateMembers(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    // Bound depth/work, preserve source separately, and normalize JSON's signed zero.
    return fileObject(cloneCanonicalValue(input, { maxNodes: limits.maxItems, maxDepth: 32, maxStringScalars: limits.maxJsonBytes }));
  } catch { return fileError('モデル情報のJSONが不正か、検査の上限を超えています。'); }
}
export const validationMetadataLimits: MetadataLimits = { maxNodes: 100_000, maxDepth: 32, maxStringScalars: 65_536,
  maxWork: 1_000_000, maxChanges: 1000, maxChangeBytes: 1_000_000, maxTotalBytes: 8_000_000, maxOperations: 20_000 };
/** Blob snapshots a view synchronously, including just its byte range. */
export function fileBlob(bytes: Uint8Array, type = '') {
  const view = bytes.buffer instanceof ArrayBuffer && !('resizable' in bytes.buffer && bytes.buffer.resizable)
    ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    : new Uint8Array(bytes);
  return new Blob([view], { type });
}

// Only immutable, built-in specification text is shared. Callers own their descriptors.
function staticGlbProfile(id: string, text: string) {
  let hash: string | undefined;
  return async (): Promise<JsonObject> => {
    hash ??= await digest(new TextEncoder().encode(text));
    return { id, specificationSha256: hash };
  };
}

export const validationGlbProfileText = 'LociView development validation GLB 1: GLB2 JSON/BIN; no external resources; explicit or sole scene; static triangle Mesh; non-sparse core accessors; core metallic-roughness and KHR_materials_unlit; embedded static PNG decoded with integrity and pixel limits; no other extensions, animation, skin, morph or implicit scene choice. Original bytes retained. Not a ratified support profile.';
export const validationGlbProfile = staticGlbProfile('development-validation-glb-1', validationGlbProfileText);
export const occurrenceGlbProfileText = 'LociView development validation GLB occurrence 1. Inherit admission, static pose, bounds and PNG integrity rules of development-validation-glb-1@077c5da2241deb7956026fe20376dee9301d70b29d10a436d673f37909e4186f without change. For the selected scene, enumerate each triangle primitive occurrence once in ascending (JSON nodeIndex, primitiveIndex), assign zero-based slotIndex, and use representationMaterial(slotIndex) including missing material. Each occurrence retains the source material semantics from its authored glTF material or the inherited implicit material. Inspect unused content under the inherited rules; do not allocate catalog slots for unused materials. Runtime provenance must bijectively match each decoded material slot to an enumerated occurrence before an override applies; no name, material-object identity, first-match or traversal-index substitution. Clones are per occurrence. The Three 0.180.0 association proof and closed witness defined by native-project-scene-recipe-2 are required; missing provenance or multi-slot decoded meshes are unsupported. Original GLB bytes and source (nodeIndex, primitiveIndex) surface identity are unchanged. Not a ratified support profile.';
export const occurrenceGlbProfile = staticGlbProfile('development-validation-glb-occurrence-1', occurrenceGlbProfileText);

export const jpegGlbProfileText = "LociView development validation GLB JPEG 1. Inherit development-validation-glb-1@077c5da2241deb7956026fe20376dee9301d70b29d10a436d673f37909e4186f exactly except embedded image admission: PNG remains unchanged; JPEG follows companion 07d JPEG-1 with JFIF immediately after SOI, SOF0/1/2, 8-bit one Y or three ordered YCbCr components, no DNL, complete bounded codestream and actual decode. Require Exif orientation absent or 1; reject invalid, duplicate or conflicting orientation. Ignore ICC and other image color metadata for textures; preserve existing material-role transfer functions, UV and alpha semantics. Decode with colorSpaceConversion none and no resize; retain original GLB/JPEG bytes including metadata. No external resources or other new feature. Not a ratified support profile.";
export const jpegGlbProfile = staticGlbProfile('development-validation-glb-jpeg-1', jpegGlbProfileText);
export const occurrenceJpegGlbProfileText = "LociView development validation GLB occurrence JPEG 1. Inherit development-validation-glb-occurrence-1@9bbf1243a3786d54a6439104614c46e502a3cdfa20dc9e9d610ee1da42cf059f exactly except replace its embedded-PNG-only admission with development-validation-glb-jpeg-1@a08a1c90496df087b1cd454dd29177ff3da7fdc8b5ebfb07156189479a8f8db8. Keep selected-scene occurrence enumeration, ordinal slots, source material semantics, per-occurrence clones, bijective Three 0.180.0 parser-association proof and original source surface identities unchanged. Conversion witnesses bind each Representation's actual exact profile, original GLB, layout and slot; ordinary sharing rederives public GLB/profile facts without private witness export. Not a ratified support profile.";
export const occurrenceJpegGlbProfile = staticGlbProfile('development-validation-glb-occurrence-jpeg-1', occurrenceJpegGlbProfileText);
