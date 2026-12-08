import { describe, expect, it, vi } from 'vitest';
import * as T from 'three';
import { Splats } from 'gaussian-splat-lite';
import { checkGsPacked } from '../src/viewer/gsPacked';
import { queueGsDecode } from '../src/viewer/gsDecodeQueue';

const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
const f32ToU32 = (v: number) => { f32[0] = v; return u32[0]!; };
function toHalfJs(value: number): number {
  const sign = value < 0 || Object.is(value, -0) ? 0x8000 : 0, mag = Math.abs(value);
  if (Number.isNaN(mag)) return 0x7e00;
  if (mag >= 65520) return sign | 0x7c00;
  if (mag === 0) return sign;
  if (mag < 2 ** -14) return sign | Math.round(mag * 2 ** 24);
  f32[0] = mag;
  const exp = ((u32[0]! >>> 23) & 255) - 127, mant = Math.round(mag * 2 ** (10 - exp));
  return sign | ((exp + 14) << 10) + mant;
}

const row = (degree = 4) => ({ center: new T.Vector3(), scales: new T.Vector3(1, 1, 1), quaternion: new T.Quaternion(),
  color: new T.Color(.5, .2, .1), opacity: .5, sh: Array.from({ length: degree * (degree + 2) }, () => new T.Color(.01, -.01, .02)) });
function mesh(count: number, degree = 4, change?: (r: ReturnType<typeof row>, i: number) => void) {
  return { isInitialized: true, numSplats: count, splats: { getNumSplats: () => count, getNumSh: () => degree,
    getSplat: (i: number) => { const r = row(degree); change?.(r, i); return r; } } } as unknown as Parameters<typeof checkGsPacked>[0];
}
describe('owned cooperative packed GS verification', () => {
  it.each([0, 1, 2, 3, 4])('checks every public decoded row at SH%d', async degree => {
    const progress = vi.fn(); await checkGsPacked(mesh(7, degree), { count: 7, degree }, new AbortController().signal, progress);
    expect(progress).toHaveBeenLastCalledWith(7);
  });
  it.each(['count', 'degree'] as const)('refuses %s mismatch before adoption', async field => {
    await expect(checkGsPacked(mesh(7), { count: field === 'count' ? 8 : 7, degree: field === 'degree' ? 3 : 4 }, new AbortController().signal)).rejects.toThrow('全係数');
  });
  it.each([0, 4, 8])('refuses invalid data at row%d including the final row', async index => {
    const mutations = [(r: ReturnType<typeof row>) => { r.center.x = NaN; }, (r: ReturnType<typeof row>) => { r.scales.z = 1e-100; },
      (r: ReturnType<typeof row>) => { r.quaternion.set(0, 0, 0, 0); }, (r: ReturnType<typeof row>) => { r.opacity = Infinity; },
      (r: ReturnType<typeof row>) => { r.sh[23]!.b = NaN; }, (r: ReturnType<typeof row>) => { r.sh.pop(); },
      (r: ReturnType<typeof row>) => { r.color.r = 1e10; }];
    for (const change of mutations) await expect(checkGsPacked(mesh(9, 4, (r, i) => { if (i === index) change(r); }), { count: 9, degree: 4 }, new AbortController().signal)).rejects.toThrow();
  });
  it('keeps the queue owner and reservation until native completion and checking cancel settle', async () => {
    vi.useFakeTimers(); const clock = vi.spyOn(performance, 'now').mockImplementation(() => 20 * clock.mock.calls.length);
    const controller = new AbortController(), progress = vi.fn(), dispose = vi.fn(), release = vi.fn(), retire = vi.fn();
    let finish!: () => void; const native = new Promise<void>(resolve => { finish = resolve; });
    const lease = queueGsDecode({}, () => ({ value: {}, initialized: native.then(() => checkGsPacked(mesh(1024), { count: 1024, degree: 4 }, controller.signal, progress)), dispose }), () => ({ release, retire }));
    const rejected = expect(lease.promise).rejects.toThrow();
    const nextFactory = vi.fn(() => ({ value: 'next', initialized: Promise.resolve(), dispose() {} })), next = queueGsDecode({}, nextFactory);
    try {
      expect(dispose).not.toHaveBeenCalled(); finish(); await Promise.resolve(); expect(progress).toHaveBeenCalledWith(256);
      expect(release).not.toHaveBeenCalled(); expect(nextFactory).not.toHaveBeenCalled(); controller.abort(); lease.cancel();
      expect(nextFactory).not.toHaveBeenCalled(); await vi.runAllTimersAsync(); await rejected; expect(await next.promise).toBe('next'); next.cancel();
      expect(dispose).toHaveBeenCalledOnce(); expect(release).toHaveBeenCalledOnce(); expect(progress).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); vi.useRealTimers(); }
  });

  function createPackedSplats(degree: 0 | 1 | 2 | 3 | 4, count = 4) {
    const shBlocksNeeded = [0, 1, 2, 4, 6][degree]!;
    const cap = Math.max(256, count), splatA = new Uint32Array(cap * 4), splatB = new Uint32Array(cap * 4);
    const extra: Record<string, Uint32Array> = {};
    for (let k = 0; k < shBlocksNeeded; k++) extra[`shBlock${k}`] = new Uint32Array(cap * 4);
    for (let i = 0; i < count; i++) {
      const i4 = i * 4;
      splatA[i4] = f32ToU32((i % 7) * 0.25 - 0.5); splatA[i4 + 1] = f32ToU32(-0.5 + (i % 5) * 0.1); splatA[i4 + 2] = f32ToU32(1.25 - (i % 4) * 0.3);
      // Row 0 uses linear opacity, row 1 uses negative shape (linear opacity fallback), rest linear.
      const shapeHalf = i % 3 === 1 ? toHalfJs(-0.5) : 0;
      splatA[i4 + 3] = toHalfJs(0.4 + (i % 5) * 0.1) | (shapeHalf << 16);
      splatB[i4] = toHalfJs(0.2 + (i % 4) * 0.05) | (toHalfJs(-0.1 + (i % 3) * 0.02) << 16);
      splatB[i4 + 1] = toHalfJs(0.05) | (toHalfJs(-1.0 + (i % 4) * 0.2) << 16);
      splatB[i4 + 2] = toHalfJs(-0.5) | (toHalfJs(0.1) << 16);
      splatB[i4 + 3] = ((100 + (i % 17) * 50) << 20) | ((300 + (i % 13) * 20) << 10) | (500 + (i % 11) * 30);
      for (let b = 0; b < shBlocksNeeded; b++) {
        const block = extra[`shBlock${b}`]!;
        for (let lane = 0; lane < 4; lane++) {
          const exp = 12 + ((i + b + lane) % 4), signs = (i + lane) & 7;
          block[i4 + lane] = ((exp << 3) | signs) << 24 | ((40 + lane * 10) << 16) | ((20 + lane * 5) << 8) | (10 + (i % 9) * 3);
        }
      }
    }
    const packed = new Splats();
    packed.initializeDecoded({
      numSplats: count, splatArrays: [splatA, splatB], extra,
      centerOnlyBoundingBox: new Float32Array(6), boundingBox: new Float32Array(6), spatialBounds: new Float32Array(Math.ceil(count / 256) * 6),
    });
    return packed;
  }

  const fallbackView = (packed: Splats): Parameters<typeof checkGsPacked>[0] => ({
    isInitialized: packed.isInitialized,
    numSplats: packed.numSplats,
    splats: {
      getNumSplats: () => packed.getNumSplats(),
      getNumSh: () => packed.getNumSh(),
      getSplat: (i: number, inc: true) => packed.getSplat(i, inc),
    } as unknown as NonNullable<Parameters<typeof checkGsPacked>[0]['splats']>,
  });

  it.each([0, 1, 2, 3, 4] as const)('verifies genuine packed Splats at SH%d without getSplat allocation and matches fallback on boundary predicates', async degree => {
    const count = 4, packed = createPackedSplats(degree, count);
    const getSplatSpy = vi.spyOn(Splats.prototype, 'getSplat');
    const fastMesh = { isInitialized: packed.isInitialized, numSplats: packed.numSplats, splats: packed };
    const fbMesh = fallbackView(packed);
    try {
      const progress = vi.fn();
      await checkGsPacked(fastMesh, { count, degree }, new AbortController().signal, progress);
      expect(getSplatSpy).not.toHaveBeenCalled();
      expect(progress).toHaveBeenLastCalledWith(count);

      await checkGsPacked(fbMesh, { count, degree }, new AbortController().signal);
      expect(getSplatSpy).toHaveBeenCalledTimes(count);
      getSplatSpy.mockClear();

      const liveA = (packed as unknown as { splatArrays: Uint32Array[] }).splatArrays[0]!;
      const liveB = (packed as unknown as { splatArrays: Uint32Array[] }).splatArrays[1]!;
      const assertParityReject = async (mutate: () => () => void, message: string) => {
        const restore = mutate();
        try {
          await expect(checkGsPacked(fastMesh, { count, degree }, new AbortController().signal)).rejects.toThrow(message);
          expect(getSplatSpy).not.toHaveBeenCalled();
          await expect(checkGsPacked(fbMesh, { count, degree }, new AbortController().signal)).rejects.toThrow(message);
          expect(getSplatSpy).toHaveBeenCalled();
          getSplatSpy.mockClear();
        } finally { restore(); }
      };

      // Nonfinite center, shape>0 half-opacity overflow, negative half-opacity, scale f32 underflow, last-SH/DC gsLinear overflow.
      await assertParityReject(() => { const s = liveA[4]!; liveA[4] = f32ToU32(NaN); return () => { liveA[4] = s; }; }, 'GSの描画データを確認できません');
      await assertParityReject(() => { const s = liveA[3]!; liveA[3] = (liveA[3]! & 0xffff) | (toHalfJs(0.5) << 16); return () => { liveA[3] = s; }; }, 'GSの描画データを確認できません');
      await assertParityReject(() => { const s = liveA[3]!; liveA[3] = toHalfJs(-0.25); return () => { liveA[3] = s; }; }, 'GSの描画データを確認できません');
      await assertParityReject(() => { const s = liveB[1]!; liveB[1] = (liveB[1]! & 0xffff) | (toHalfJs(-104) << 16); return () => { liveB[1] = s; }; }, 'GSの描画データを確認できません');

      if (degree === 0) {
        await assertParityReject(() => { const s = liveB[0]!; liveB[0] = (liveB[0]! & 0xffff0000) | toHalfJs(200); return () => { liveB[0] = s; }; }, 'GSの色を正しく合成できる範囲を超えています');
      } else {
        const lastCoeff = degree * (degree + 2) - 1;
        const shBlock = (packed as unknown as { extra: Record<string, Uint32Array> }).extra[`shBlock${lastCoeff >> 2}`]!;
        const idx = (count - 1) * 4 + (lastCoeff & 3);
        await assertParityReject(() => { const s = shBlock[idx]!; shBlock[idx] = (31 << 27) | 255; return () => { shBlock[idx] = s; }; }, 'GSの色を正しく合成できる範囲を超えています');
      }
    } finally {
      getSplatSpy.mockRestore();
      packed.dispose();
    }
  });

  it('falls back to getSplat for inherited/subclass and own-property overrides with native packed arrays', async () => {
    let subCalls = 0;
    class CustomSplats extends Splats {
      override getSplat(index: number, includeSh?: boolean) {
        subCalls++;
        const res = super.getSplat(index, includeSh as true);
        if (index === 1) res.center.x = NaN;
        return res;
      }
    }
    const base = createPackedSplats(4, 2);
    const sub = new CustomSplats();
    sub.initializeDecoded({
      numSplats: 2,
      splatArrays: (base as unknown as { splatArrays: [Uint32Array, Uint32Array] }).splatArrays,
      extra: (base as unknown as { extra: Record<string, Uint32Array> }).extra,
      centerOnlyBoundingBox: new Float32Array(6), boundingBox: new Float32Array(6), spatialBounds: new Float32Array(6),
    });
    await expect(checkGsPacked({ isInitialized: sub.isInitialized, numSplats: sub.numSplats, splats: sub }, { count: 2, degree: 4 }, new AbortController().signal)).rejects.toThrow('GSの描画データを確認できません');
    expect(subCalls).toBe(2);

    const own = createPackedSplats(0, 2);
    let ownCalls = 0;
    (own as unknown as { getSplat: (i: number, inc?: boolean) => ReturnType<Splats['getSplat']> }).getSplat = (i, inc) => {
      ownCalls++;
      return Splats.prototype.getSplat.call(own, i, inc as true);
    };
    await checkGsPacked({ isInitialized: own.isInitialized, numSplats: own.numSplats, splats: own }, { count: 2, degree: 0 }, new AbortController().signal);
    expect(ownCalls).toBe(2);

    base.dispose(); sub.dispose(); own.dispose();
  });

  it('aborts and disposes packed Splats decode queue reservation mid-run without advancing to trailing rows', async () => {
    vi.useFakeTimers();
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => 20 * clock.mock.calls.length);
    const packed = createPackedSplats(4, 512), controller = new AbortController();
    const progress = vi.fn(), dispose = vi.fn(() => packed.dispose()), release = vi.fn(), retire = vi.fn();
    let finish!: () => void; const native = new Promise<void>(resolve => { finish = resolve; });
    const lease = queueGsDecode({}, () => ({
      value: packed,
      initialized: native.then(() => checkGsPacked({ isInitialized: packed.isInitialized, numSplats: packed.numSplats, splats: packed }, { count: 512, degree: 4 }, controller.signal, progress)),
      dispose,
    }), () => ({ release, retire }));
    const rejected = expect(lease.promise).rejects.toThrow();
    const next = queueGsDecode({}, () => ({ value: 'next', initialized: Promise.resolve(), dispose() {} }));
    try {
      finish(); await Promise.resolve();
      expect(progress).toHaveBeenCalledWith(256);
      expect(release).not.toHaveBeenCalled();
      controller.abort(); lease.cancel();
      await vi.runAllTimersAsync(); await rejected;
      expect(await next.promise).toBe('next'); next.cancel();
      expect(dispose).toHaveBeenCalledOnce();
      expect(release).toHaveBeenCalledOnce();
      expect(progress).toHaveBeenCalledTimes(1);
    } finally { clock.mockRestore(); vi.useRealTimers(); packed.dispose(); }
  });
});
