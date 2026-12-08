import { Splats, type SplatMesh } from 'gaussian-splat-lite';
import { gsLinear } from '../domain/gsSource';

type PackedMesh = Pick<SplatMesh, 'isInitialized' | 'numSplats' | 'splats'>;
const yieldTask = () => new Promise<void>(resolve => setTimeout(resolve, 0));
const SH_KEYS = ['shBlock0', 'shBlock1', 'shBlock2', 'shBlock3', 'shBlock4', 'shBlock5'] as const;
const SH_ARRAY_COUNTS = [0, 1, 2, 4, 6] as const;
const halfView = new Uint32Array(1), halfFloat = new Float32Array(halfView.buffer);
let luts: { half: Float32Array; quat: Float64Array; shScale: Float64Array } | undefined;
function packedLuts() {
  if (luts) return luts;
  const half = new Float32Array(65_536);
  for (let v = 0; v < 65_536; v++) {
    const sign = (v >>> 15) & 1, exp = (v >>> 10) & 31, frac = v & 1023;
    let bits: number;
    if (exp === 0) {
      if (frac === 0) bits = sign << 31;
      else {
        let m = frac, adj = -14;
        while ((m & 1024) === 0) { m <<= 1; adj -= 1; }
        bits = (sign << 31) | ((adj + 127) << 23) | ((m & 1023) << 13);
      }
    } else if (exp === 31) bits = (sign << 31) | (frac === 0 ? 0x7f800000 : 0x7fc00000);
    else bits = (sign << 31) | ((exp - 15 + 127) << 23) | (frac << 13);
    halfView[0] = bits;
    half[v] = halfFloat[0]!;
  }
  const quat = Float64Array.from({ length: 4096 * 2 }, (_, i) => {
    const halfTheta = ((i >>> 1) / 4095) * 0.5 * Math.PI;
    return i & 1 ? Math.cos(halfTheta) : Math.sin(halfTheta);
  });
  const shScale = Float64Array.from({ length: 32 }, (_, exp) => (2 ** (exp - 15)) / 255);
  return luts = { half, quat, shScale };
}
function isNativeU32(value: unknown, minLength: number): value is Uint32Array {
  return value instanceof Uint32Array && Object.getPrototypeOf(value) === Uint32Array.prototype &&
    value.byteOffset % 4 === 0 && value.length >= minLength && value.buffer.byteLength >= value.byteOffset + minLength * 4;
}
interface PackedBacking {
  readonly centers: Float32Array;
  readonly splatA: Uint32Array;
  readonly splatB: Uint32Array;
  readonly shBlocks: readonly Uint32Array[];
}
function extractPackedBacking(splats: PackedMesh['splats'], count: number, degree: number): PackedBacking | null {
  if (!(splats instanceof Splats) || Object.getPrototypeOf(splats) !== Splats.prototype ||
      Object.prototype.hasOwnProperty.call(splats, 'getSplat') ||
      Object.prototype.hasOwnProperty.call(splats, 'getNumSh') ||
      Object.prototype.hasOwnProperty.call(splats, 'getNumSplats') ||
      splats.getSplat !== Splats.prototype.getSplat ||
      splats.getNumSh !== Splats.prototype.getNumSh ||
      splats.getNumSplats !== Splats.prototype.getNumSplats) return null;
  const raw = splats as unknown as { splatArrays?: unknown; extra?: Record<string, unknown> };
  if (!Array.isArray(raw.splatArrays) || Object.getPrototypeOf(raw.splatArrays) !== Array.prototype || raw.splatArrays.length < 2) return null;
  const splatA = raw.splatArrays[0], splatB = raw.splatArrays[1], minLen = count * 4;
  if (!isNativeU32(splatA, minLen) || !isNativeU32(splatB, minLen)) return null;
  const needed = SH_ARRAY_COUNTS[degree];
  if (needed === undefined) return null;
  const shBlocks: Uint32Array[] = [];
  if (needed > 0) {
    if (!raw.extra || typeof raw.extra !== 'object' || Object.getPrototypeOf(raw.extra) !== Object.prototype) return null;
    for (let k = 0; k < needed; k++) {
      const block = raw.extra[SH_KEYS[k]!];
      if (!isNativeU32(block, minLen)) return null;
      shBlocks.push(block);
    }
  }
  return { centers: new Float32Array(splatA.buffer, splatA.byteOffset, splatA.length), splatA, splatB, shBlocks };
}

/** Exact packed predicates, cooperatively checked before the queue adopts a mesh. */
export async function checkGsPacked(mesh: PackedMesh, source: { count: number; degree: number }, signal: AbortSignal,
  progress?: (checked: number) => void): Promise<void> {
  signal.throwIfAborted();
  if (!mesh.isInitialized || mesh.numSplats !== source.count || !mesh.splats ||
      mesh.splats.getNumSplats() !== source.count || mesh.splats.getNumSh() !== source.degree)
    throw Error('GSの全係数を表示できません。');
  const weights = Array.from({ length: source.degree * (source.degree + 2) }, (_, k) => Math.sqrt((2 * Math.floor(Math.sqrt(k + 1)) + 1) / (4 * Math.PI)));
  const backing = extractPackedBacking(mesh.splats, source.count, source.degree);
  const tables = backing ? packedLuts() : null;
  let deadline = performance.now() + 8;
  for (let i = 0; i < source.count; i++) {
    let r: number, g: number, b: number;
    if (backing && tables) {
      const i4 = i * 4, { centers, splatA, splatB, shBlocks } = backing, { half, quat, shScale } = tables;
      const cx = centers[i4]!, cy = centers[i4 + 1]!, cz = centers[i4 + 2]!;
      const opWord = splatA[i4 + 3]!, wB0 = splatB[i4]!, wB1 = splatB[i4 + 1]!, wB2 = splatB[i4 + 2]!, wB3 = splatB[i4 + 3]!;
      const shape = half[opWord >>> 16]!;
      const opacity = shape > 0 ? Math.exp(((Math.min(shape, 1) * 4 + 1) ** 2 - 1) / Math.E) : half[opWord & 65_535]!;
      const r0 = half[wB0 & 65_535]!, g0 = half[wB0 >>> 16]!, b0 = half[wB1 & 65_535]!;
      const sx = Math.exp(half[wB1 >>> 16]!), sy = Math.exp(half[wB2 & 65_535]!), sz = Math.exp(half[wB2 >>> 16]!);
      let ox = ((wB3 & 1023) / 1023) * 2 - 1, oy = (((wB3 >>> 10) & 1023) / 1023) * 2 - 1;
      const oz = 1 - Math.abs(ox) - Math.abs(oy), fold = Math.max(-oz, 0);
      ox += ox >= 0 ? -fold : fold; oy += oy >= 0 ? -fold : fold;
      const invLen = 1 / Math.sqrt(ox * ox + oy * oy + oz * oz), angle = wB3 >>> 20, sine = quat[angle * 2]!;
      const qx = ox * invLen * sine, qy = oy * invLen * sine, qz = oz * invLen * sine, qw = quat[angle * 2 + 1]!;
      const qLenSq = qx * qx + qy * qy + qz * qz + qw * qw;
      if (!Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz) ||
          !Number.isFinite(sx) || !Number.isFinite(sy) || !Number.isFinite(sz) ||
          sx <= 0 || sy <= 0 || sz <= 0 ||
          !Number.isFinite(Math.fround(sx)) || !Number.isFinite(Math.fround(sy)) || !Number.isFinite(Math.fround(sz)) ||
          Math.fround(sx) <= 0 || Math.fround(sy) <= 0 || Math.fround(sz) <= 0 ||
          !Number.isFinite(qLenSq) || qLenSq <= 0 ||
          !Number.isFinite(opacity) || opacity < 0 || opacity > 1 ||
          !Number.isFinite(r0) || !Number.isFinite(g0) || !Number.isFinite(b0))
        throw Error('GSの描画データを確認できません。');
      r = Math.abs(r0); g = Math.abs(g0); b = Math.abs(b0);
      for (let k = 0; k < weights.length; k++) {
        const word = shBlocks[k >> 2]![i4 + (k & 3)]!, mult = shScale[word >>> 27]!;
        const shr = (word & 255) * mult, shg = ((word >>> 8) & 255) * mult, shb = ((word >>> 16) & 255) * mult;
        if (!Number.isFinite(shr) || !Number.isFinite(shg) || !Number.isFinite(shb)) throw Error('GSの描画データを確認できません。');
        const w = weights[k]!; r += shr * w; g += shg * w; b += shb * w;
      }
    } else {
      const s = mesh.splats.getSplat(i, true), c = s.center, z = s.scales, q = s.quaternion, rgb = s.color;
      if (!Number.isFinite(c.x) || !Number.isFinite(c.y) || !Number.isFinite(c.z) ||
          !Number.isFinite(z.x) || !Number.isFinite(z.y) || !Number.isFinite(z.z) ||
          z.x <= 0 || z.y <= 0 || z.z <= 0 ||
          !Number.isFinite(Math.fround(z.x)) || !Number.isFinite(Math.fround(z.y)) || !Number.isFinite(Math.fround(z.z)) ||
          Math.fround(z.x) <= 0 || Math.fround(z.y) <= 0 || Math.fround(z.z) <= 0 ||
          !Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w) || q.lengthSq() <= 0 ||
          !Number.isFinite(s.opacity) || s.opacity < 0 || s.opacity > 1 ||
          !Number.isFinite(rgb.r) || !Number.isFinite(rgb.g) || !Number.isFinite(rgb.b) || s.sh.length !== weights.length)
        throw Error('GSの描画データを確認できません。');
      r = Math.abs(rgb.r); g = Math.abs(rgb.g); b = Math.abs(rgb.b);
      for (let k = 0; k < s.sh.length; k++) {
        const sh = s.sh[k]!;
        if (!Number.isFinite(sh.r) || !Number.isFinite(sh.g) || !Number.isFinite(sh.b)) throw Error('GSの描画データを確認できません。');
        r += Math.abs(sh.r) * weights[k]!; g += Math.abs(sh.g) * weights[k]!; b += Math.abs(sh.b) * weights[k]!;
      }
    }
    const linearR = gsLinear(r), linearG = gsLinear(g), linearB = gsLinear(b);
    if (!Number.isFinite(linearR) || linearR > 65504 || !Number.isFinite(linearG) || linearG > 65504 ||
        !Number.isFinite(linearB) || linearB > 65504) throw Error('GSの色を正しく合成できる範囲を超えています。');
    if ((i + 1) % 256 === 0 && performance.now() >= deadline) {
      signal.throwIfAborted(); progress?.(i + 1); await yieldTask(); signal.throwIfAborted(); deadline = performance.now() + 8;
    }
  }
  signal.throwIfAborted(); progress?.(source.count);
}
