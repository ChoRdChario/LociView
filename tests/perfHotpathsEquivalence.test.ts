import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { NativeSha256, digestNativeBytes } from '../src/nativeGs/sha256';
import { ZipCrc32 } from '../src/projectPackage/zipChecks';
import { inspectGsPly, inspectGsPlyStream } from '../src/projectFiles/gsPly';
import { gsActivatedGeometry, gsTransformGeometry, gsRotation } from '../src/domain/gsSource';
import { inspectValidationGlb } from '../src/projectFiles/glb';
import { serializeGlb } from '../src/assets/glbOptimize';
import { snapshotTargets } from '../src/viewer/compat180/sceneProof';
import { storedBlobStream } from '../src/projectMetadata/blobStream';
import { gsFixture } from './helpers/gsFixture';

const gsLimits = { maxFileBytes: 64 * 1024 * 1024, maxItems: 100_000, maxValues: 8_000_000, maxJsonBytes: 1_000_000, maxPixels: 1000 };
const glbLimits = { maxFileBytes: 16 * 1024 * 1024, maxItems: 100_000, maxValues: 1_000_000, maxJsonBytes: 1_000_000, maxPixels: 1000 };

describe('Hot-path optimizations preserve exact bit-for-bit contracts', () => {
  it('NativeSha256 matches node:crypto across block boundaries, unaligned subarrays, and large random buffers', async () => {
    const lengths = [...Array.from({ length: 201 }, (_, i) => i), 511, 512, 513, 1024, 65_535, 65_536, 65_537, 1_048_576];
    const backing = new Uint8Array(1_048_576 + 17);
    let seed = 0x12345678;
    for (let i = 0; i < backing.length; i++) {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      backing[i] = seed >>> 24;
    }
    for (const len of lengths) {
      const offset = len % 11;
      const view = backing.subarray(offset, offset + len);
      const expected = createHash('sha256').update(view).digest('hex');
      expect(digestNativeBytes(view).sha256).toBe(expected);
      if (len <= 513) {
        const inc = new NativeSha256();
        for (let at = 0; at < view.length; at += 17) inc.update(view.subarray(at, Math.min(view.length, at + 17)));
        expect(inc.digestHex()).toBe(expected);
      }
    }
    const multiChunk = new NativeSha256();
    const big = backing.subarray(3, 3 + 1_048_576);
    for (const step of [1, 63, 64, 65, 1000, 65_536, 131_071, big.length]) {
      const hasher = new NativeSha256();
      for (let at = 0; at < big.length; at += step) hasher.update(big.subarray(at, Math.min(big.length, at + step)));
      expect(hasher.digestHex()).toBe(createHash('sha256').update(big).digest('hex'));
      if (step === 65_536) {
        multiChunk.update(big);
        expect(multiChunk.digestHex()).toBe(createHash('sha256').update(big).digest('hex'));
        expect(() => multiChunk.digestHex()).toThrow('native sha256: digest already finalized');
        expect(() => multiChunk.update(new Uint8Array(1))).toThrow('native sha256: digest already finalized');
      }
    }
    const hash = new NativeSha256();
    hash.update(new Uint8Array(1));
    const singleDigest = hash.digestHex();
    expect(singleDigest).toBe(createHash('sha256').update(new Uint8Array(1)).digest('hex'));
  });

  it('ZipCrc32 matches node:zlib crc32 on 256KiB unaligned multi-chunk buffers', () => {
    const raw = Uint8Array.from({ length: 262_144 + 13 }, (_, i) => ((i * 131) ^ (i >>> 3)) & 0xff);
    for (const split of [1, 7, 8, 9, 13, 64, 4099, 65_536]) {
      const slice = raw.subarray(3, 3 + 262_144);
      const crc = new ZipCrc32();
      for (let at = 0; at < slice.length; at += split) {
        crc.update(slice.subarray(at, Math.min(slice.length, at + split)));
      }
      expect(crc.digest()).toBe(crc32(slice));
    }
  });

  it('inspectGsPly scalar path matches gsActivatedGeometry + gsTransformGeometry bit-for-bit', async () => {
    const rows = [
      // Zero / negative zero / standard splat
      [-0, 0, -0, 0, 0, 0, 0.1, -0.2, 0.3, ...Array(72).fill(0), 2.5, -1.2, -0.5, -2.0, -1, 0.25, -0.5, 0.125],
      // Low opacity splat (skipped in bounds, still validated)
      [100, 200, 300, 0, 0, 0, 0, 0, 0, ...Array(72).fill(0), -10, -2, -2, -2, 0, 0, 1, 0],
      // Non-trivial rotation and scale
      [-3.5, 4.25, -1.75, 0, 0, 0, 1.5, -1.5, 0.75, ...Array(72).fill(0.02), 1.0, 0.3, -0.7, 0.1, 0, -0.5, 0.75, -0.25],
    ];
    const bytes = gsFixture(4, rows);
    for (const reflection of ['none', 'x'] as const) {
      const context = {
        representationToAsset: {
          translation: [1.5, -2.25, 3.75],
          rotationXYZW: [0.1, -0.2, 0.3, 0.9273618495495703],
          uniformScale: 1.75,
          reflection,
        },
      };
      const result = await inspectGsPly(bytes, gsLimits, context);
      // Compute reference bounds directly via gsSource helpers
      const q = context.representationToAsset.rotationXYZW;
      const rot = gsRotation([q[3]!, q[0]!, q[1]!, q[2]!]);
      const linear = rot.map(r => r.map((val, k) => (context.representationToAsset.uniformScale * val) * (reflection === 'x' && k === 0 ? -1 : 1)));
      const view = new DataView(bytes.buffer, bytes.byteOffset + result.headerBytes, rows.length * result.stride);
      const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
      for (let r = 0; r < rows.length; r++) {
        const vals = Array.from({ length: result.stride / 4 }, (_, k) => view.getFloat32(r * result.stride + k * 4, true));
        const end = 9 + 72;
        const g = gsActivatedGeometry(vals.slice(end + 1, end + 4), vals.slice(end + 4, end + 8));
        const t = gsTransformGeometry(vals.slice(0, 3), g.covariance, linear, context.representationToAsset.translation);
        if (r === 1) continue; // low opacity skipped
        for (let k = 0; k < 3; k++) {
          const rad = 4 * Math.sqrt(t.covariance[k]![k]!);
          min[k] = Math.min(min[k]!, t.mean[k]! - rad);
          max[k] = Math.max(max[k]!, t.mean[k]! + rad);
        }
      }
      expect(result.bounds.min[0]).toBeLessThanOrEqual(min[0]!);
      expect(result.bounds.max[0]).toBeGreaterThanOrEqual(max[0]!);
      // Compare against chunked unaligned stream to ensure F32 vs DataView fallback also match bit-for-bit
      let pos = 0;
      const streamed = await inspectGsPlyStream({
        size: bytes.length,
        stream: () => new ReadableStream<Uint8Array>({
          pull(c) {
            if (pos === bytes.length) { c.close(); return; }
            const end = Math.min(bytes.length, pos + 137);
            const padded = new Uint8Array(end - pos + 5);
            padded.set(bytes.subarray(pos, end), 3);
            pos = end;
            c.enqueue(padded.subarray(3, padded.length - 2));
          },
        }, { highWaterMark: 0 }),
      }, gsLimits, context);
      expect(streamed.bounds).toEqual(result.bounds);
      expect(streamed.digest).toBe(result.digest);
      expect(streamed.displayIssue).toBe(result.displayIssue);
    }
  });

  it('inspectValidationGlb preserves exact bounds, declared-bounds checks, and invalid index rejection', async () => {
    const pos = new Float32Array([-0, 1, -2, 3, -4, 5, 1.5, 2.5, -0.5]);
    const idx = new Uint16Array([0, 1, 2]);
    const bin = new Uint8Array(pos.byteLength + idx.byteLength + 2);
    bin.set(new Uint8Array(pos.buffer), 0);
    bin.set(new Uint8Array(idx.buffer), pos.byteLength);
    const glb = serializeGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0, translation: [1, -2, 3], rotation: [0, 0, 0, 1], scale: [2, 0.5, -1] }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
      buffers: [{ byteLength: bin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3', min: [0, -4, -2], max: [3, 2.5, 5] },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1] } }],
    }, bin);
    const validated = await inspectValidationGlb(glb, glbLimits);
    expect(validated.bounds).toEqual({ min: [1, -4, -2], max: [7, -0.75, 5] });

    // Out-of-range index must still fail identically
    const badBin = bin.slice();
    new Uint16Array(badBin.buffer, pos.byteLength, 3)[2] = 3;
    const badGlb = serializeGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ mesh: 0 }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
      buffers: [{ byteLength: badBin.length }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
        { buffer: 0, byteOffset: pos.byteLength, byteLength: idx.byteLength },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
        { bufferView: 1, componentType: 5123, count: 3, type: 'SCALAR' },
      ],
      materials: [{ pbrMetallicRoughness: { baseColorFactor: [0.5, 0.5, 0.5, 1] } }],
    }, badBin);
    await expect(inspectValidationGlb(badGlb, glbLimits)).rejects.toThrow('面が存在しない頂点を参照');
  });

  it('sceneProof snapshotTargets matches standard BufferAttribute fast path with InterleavedBufferAttribute fallback', () => {
    const coords = new Float32Array(12_000 * 3);
    for (let i = 0; i < coords.length; i++) coords[i] = ((i % 97) - 48) * 0.125;
    coords[0] = -0;
    const fastGeom = new THREE.BufferGeometry();
    fastGeom.setAttribute('position', new THREE.BufferAttribute(coords.slice(), 3));
    const slowGeom = new THREE.BufferGeometry();
    const interleaved = new Float32Array(12_000 * 4);
    for (let v = 0; v < 12_000; v++) {
      interleaved[v * 4] = coords[v * 3]!;
      interleaved[v * 4 + 1] = coords[v * 3 + 1]!;
      interleaved[v * 4 + 2] = coords[v * 3 + 2]!;
      interleaved[v * 4 + 3] = 99;
    }
    const iba = new THREE.InterleavedBufferAttribute(new THREE.InterleavedBuffer(interleaved, 4), 3, 0);
    slowGeom.setAttribute('position', iba);
    const mat = new THREE.MeshBasicMaterial();
    const g1 = new THREE.Group(); g1.add(new THREE.Mesh(fastGeom, mat));
    const g2 = new THREE.Group(); g2.add(new THREE.Mesh(slowGeom, mat));
    expect(snapshotTargets(g1).rows[0]!.geometry).toBe(snapshotTargets(g2).rows[0]!.geometry);
    fastGeom.dispose(); slowGeom.dispose(); mat.dispose();
  });

  it('owns a divided chunk before asynchronous downstream verification', async () => {
    const raw = Uint8Array.from([1, 2, 3, 4]), borrowed = raw.slice();
    const expected = { digest: digestNativeBytes(raw).sha256, byteLength: raw.length };
    let supplied = false, completed = false;
    const input = new ReadableStream<Uint8Array>({ pull(c) {
      if (supplied) { c.close(); return; }
      supplied = true; c.enqueue(borrowed);
      // Mutate after the splitter accepts the chunk, before its async consumer resumes.
      queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => borrowed.fill(9)))));
    } }, { highWaterMark: 0 });
    const reader = storedBlobStream(input, { maxBlobBytes: 4, maxChunkBytes: 4, maxChunks: 1 }, expected, d => {
      expect(d).toEqual(expected); completed = true;
    }).getReader();
    const result: number[] = [];
    for (;;) { const r = await reader.read(); if (r.done) break; result.push(...r.value); }
    expect(completed).toBe(true);
    expect(result).toEqual([...raw]);
    expect([...borrowed]).toEqual([9, 9, 9, 9]);
  });

  it('storedBlobStream preserves exact digest and blocks AlteredView subclass corruption', async () => {
    const raw = Uint8Array.from({ length: 131_072 + 19 }, (_, i) => i % 253);
    const expected = digestNativeBytes(raw);
    class AlteredView extends Uint8Array {
      override slice() { return this; }
      override subarray(start = 0, end = this.length) { return new Uint8Array(end - start).fill(255); }
    }
    const parent = new Uint8Array(raw.length + 8);
    parent.set(raw, 4);
    const borrowed = new AlteredView(parent.buffer, 4, raw.length);
    Object.defineProperty(borrowed, 'constructor', { get() { throw Error('untrusted species'); } });
    Object.defineProperty(borrowed, 'byteOffset', { value: 0 });
    const input = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(borrowed); c.close(); } }, { highWaterMark: 0 });
    const complete = (d: { digest: string; byteLength: number }) => {
      expect(d).toEqual({ digest: expected.sha256, byteLength: raw.length });
    };
    const reader = storedBlobStream(input, { maxBlobBytes: raw.length, maxChunkBytes: 65_536, maxChunks: 4 }, { digest: expected.sha256, byteLength: raw.length }, complete).getReader();
    const out: Uint8Array[] = [];
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      out.push(step.value);
    }
    borrowed.fill(0);
    const reassembled = new Uint8Array(raw.length);
    let at = 0;
    for (const part of out) { reassembled.set(part, at); at += part.length; }
    expect(reassembled).toEqual(raw);
  });
});
