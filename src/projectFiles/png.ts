import { pngDimensions } from '../viewer/rasterDimensions';
import { RasterResourceError, type RasterResources } from '../viewer/rasterResources';
import { checkFileLimits, fileError, fileLimitError, type FileValidationLimits } from './validation';

export interface DecodedPng { readonly width: number; readonly height: number; close(): void }
export type PngDecoder = ((bytes: Uint8Array, signal?: AbortSignal) => Promise<DecodedPng>) & { readonly rasterResources?: RasterResources };
// Only the exact private array read from this immutable range may borrow its texture
// slices. No association survives the inspection, even if a decoder retains a view.
const restoreSources = new WeakMap<ArrayBuffer, Blob>();
export async function inspectRestoreSource<T>(file: Blob, length: number, limits: FileValidationLimits,
  inspect: (bytes: Uint8Array<ArrayBuffer>) => Promise<T>): Promise<T> {
  const source = Blob.prototype.slice.call(file);
  if (!length || source.size !== length || source.size > limits.maxFileBytes) return fileError('復元する本体の大きさが不正です。');
  const buffer = await source.arrayBuffer();
  if (buffer.byteLength !== length) return fileError('復元する本体の大きさが一致しません。');
  restoreSources.set(buffer, source);
  try { return await inspect(new Uint8Array(buffer)); }
  finally { restoreSources.delete(buffer); }
}

/** Blob snapshots just this view, including for embedded images with a non-zero offset. */
export function rasterBlob(bytes: Uint8Array, type: 'image/png' | 'image/jpeg') {
  const source = bytes.buffer instanceof ArrayBuffer && restoreSources.get(bytes.buffer);
  if (source) return source.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength, type);
  const view = bytes.buffer instanceof ArrayBuffer ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(bytes);
  return new Blob([view], { type });
}
export const browserPngDecoder: PngDecoder = async bytes => {
  if (typeof createImageBitmap !== 'function') return fileError('このブラウザでは画像の内容を検証できません。');
  return createImageBitmap(rasterBlob(bytes, 'image/png'));
};
const crcTable = new Uint32Array(8 * 256);
for (let i = 0; i < 256; i++) {
  let c = i; for (let bit = 0; bit < 8; bit++) c = (c >>> 1) ^ ((c & 1) ? 0xedb88320 : 0);
  crcTable[i] = c >>> 0;
}
for (let i = 256; i < crcTable.length; i++) {
  const value = crcTable[i - 256]!;
  crcTable[i] = (value >>> 8) ^ crcTable[value & 255]!;
}
function crc(bytes: Uint8Array): number {
  let c = 0xffffffff, i = 0;
  for (; i + 8 <= bytes.length; i += 8) {
    const word = c ^ bytes[i]! ^ (bytes[i + 1]! << 8) ^ (bytes[i + 2]! << 16) ^ (bytes[i + 3]! << 24);
    c = crcTable[7 * 256 + (word & 255)]! ^ crcTable[6 * 256 + ((word >>> 8) & 255)]! ^ crcTable[5 * 256 + ((word >>> 16) & 255)]! ^ crcTable[4 * 256 + (word >>> 24)]! ^
      crcTable[3 * 256 + bytes[i + 4]!]! ^ crcTable[2 * 256 + bytes[i + 5]!]! ^ crcTable[256 + bytes[i + 6]!]! ^ crcTable[bytes[i + 7]!]!;
  }
  for (; i < bytes.length; i++) c = crcTable[(c ^ bytes[i]!) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
/** Complete framing and CRCs. Pixel decoding is a separate operation. */
export function pngStructure(input: Uint8Array, limits: FileValidationLimits) {
  checkFileLimits(limits);
  if (input.length > limits.maxFileBytes) return fileLimitError('PNGの容量',input.length,limits.maxFileBytes,'B');
  const bytes = input, dimensions = pngDimensions(bytes);
  if (!dimensions) return fileError('PNGの大きさを確認してください。');
  const maximum = limits.maxStaticPixels ?? limits.maxPixels;
  if(dimensions.width*dimensions.height>maximum)return fileLimitError(`PNGの画素数（${dimensions.width}×${dimensions.height}）`,dimensions.width*dimensions.height,maximum,'画素');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); let offset = 8, chunks = 0, idat = false, endedData = false, ended = false;
  let palette = false, dataBytes = 0;
  const depth = bytes[24]!, color = bytes[25]!;
  while (offset + 12 <= bytes.length) {
    if (++chunks > limits.maxItems) return fileError('PNGの項目数が上限を超えています。');
    const size = view.getUint32(offset), end = offset + size + 12;
    if (end > bytes.length) return fileError('PNGが途中で切れています。');
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    if (!/^[A-Za-z]{4}$/.test(type) || crc(bytes.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4))
      return fileError('PNGの内容が壊れています。');
    if (chunks === 1 ? type !== 'IHDR' || size !== 13 : type === 'IHDR') return fileError('PNGのヘッダーが不正です。');
    if (type === 'IHDR') {
      const depths = color === 0 ? [1, 2, 4, 8, 16] : color === 3 ? [1, 2, 4, 8] :
        [2, 4, 6].includes(color) ? [8, 16] : [];
      if (!depths.includes(depth) || bytes[26] !== 0 || bytes[27] !== 0 || bytes[28]! > 1)
        return fileError('PNGの画素形式が不正です。');
    }
    if (type === 'PLTE') {
      if (palette || idat || color === 0 || color === 4 || !size || size % 3 || size > 768 || (color === 3 && size / 3 > 2 ** depth))
        return fileError('PNGのパレットが不正です。');
      palette = true;
    }
    if (type === 'IDAT') dataBytes += size;
    if (['acTL', 'fcTL', 'fdAT'].includes(type)) return fileError('アニメーションPNGにはまだ対応していません。','unsupported');
    if (type[0] === type[0]!.toUpperCase() && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(type))
      return fileError('未対応のPNG形式です。','unsupported');
    if (type === 'IDAT') { if (endedData) return fileError('PNGの画像データの順序が不正です。'); idat = true; }
    else if (idat) endedData = true;
    offset = end;
    if (type === 'IEND') { if (size || !idat || offset !== bytes.length) return fileError('PNGの終端が不正です。'); ended = true; break; }
  }
  if (!ended || !dataBytes || (color === 3 && !palette)) return fileError('PNGの画像データが不足しています。');
  return dimensions;
}
/** Decode already structure-checked owned PNG bytes and verify decoded dimensions. */
export async function decodeCheckedValidationPng(bytes: Uint8Array, dimensions: { width: number; height: number }, decode: PngDecoder = browserPngDecoder, signal?: AbortSignal) {
  let image: DecodedPng | undefined;
  try {
    image = await (signal ? decode(bytes, signal) : decode(bytes));
    if (image.width !== dimensions.width || image.height !== dimensions.height) return fileError('PNGの表示サイズが一致しません。');
  } catch (error) { if (error instanceof RasterResourceError || error instanceof Error && error.name === 'AbortError') throw error; return fileError('PNGの画像を表示できません。','decode'); }
  finally { image?.close(); }
  return dimensions;
}
export async function inspectValidationPng(input: Uint8Array, limits: FileValidationLimits, decode: PngDecoder = browserPngDecoder, signal?: AbortSignal) {
  const bytes = input.slice(), dimensions = pngStructure(bytes, limits);
  return decodeCheckedValidationPng(bytes, dimensions, decode, signal);
}
