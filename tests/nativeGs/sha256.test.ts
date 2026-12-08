import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { digestNativeBytes, digestNativeStream, hashingNativeStream, hashOwnedBytes, NativeSha256 } from '../../src/nativeGs/sha256';

function chunked(chunks: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      const value = chunks[index++];
      if (value === undefined) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
  });
}

describe('native streaming SHA-256', () => {
  it('matches standard vectors without whole-buffer WebCrypto', async () => {
    expect(digestNativeBytes(new Uint8Array()).sha256).toBe(
      'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    );
    expect((await digestNativeStream(chunked(['a', 'b', 'c']))).sha256).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
    const millionA = new Uint8Array(1_000_000).fill(0x61);
    expect(digestNativeBytes(millionA).sha256).toBe(
      'cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0',
    );
  });

  it('hashes the same chunks that reach the writer', async () => {
    let completed: { byteLength: number; sha256: string } | null = null;
    const passed = await new Response(hashingNativeStream(chunked(['stream', '-', 'verified']), (result) => {
      completed = result;
    })).arrayBuffer();
    expect(new TextDecoder().decode(passed)).toBe('stream-verified');
    expect(completed).toEqual(digestNativeBytes(new TextEncoder().encode('stream-verified')));
  });

  it('hashes only the supplied buffer range with or without the browser digest', async () => {
    const bytes = new TextEncoder().encode('[abc]').subarray(1, 4);
    const expected = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
    expect(await hashOwnedBytes(bytes)).toBe(expected);
    vi.stubGlobal('crypto', {});
    try { expect(await hashOwnedBytes(bytes)).toBe(expected); }
    finally { vi.unstubAllGlobals(); }
  });

  it('matches Node crypto SHA-256 across unaligned offsets, tail lengths, splits, and large buffers', () => {
    for (const length of [0, 1, 7, 55, 56, 63, 64, 65, 119, 120, 128, 191, 256, 65_536]) {
      for (const offset of [0, 1, 3, 7, 63, 64, 65]) {
        const backing = Uint8Array.from({ length: length + offset + 5 }, (_, i) => ((i * 131) ^ (i >>> 4)) & 0xff);
        const view = backing.subarray(offset, offset + length);
        const expected = createHash('sha256').update(view).digest('hex');
        const h = new NativeSha256();
        h.update(view);
        expect(h.digestHex()).toBe(expected);
      }
    }
    const large = Uint8Array.from({ length: 1_048_576 + 17 }, (_, i) => ((i * 73) ^ (i >>> 7)) & 0xff);
    const expectedLarge = createHash('sha256').update(large).digest('hex');
    for (const step of [1, 7, 63, 64, 65, 131, 65_536]) {
      const h = new NativeSha256();
      for (let at = 0; at < large.length; at += step) {
        h.update(large.subarray(at, Math.min(large.length, at + step)));
      }
      expect(h.digestHex()).toBe(expectedLarge);
      expect(() => h.update(new Uint8Array(1))).toThrow(/finalized/);
      expect(() => h.digestHex()).toThrow(/finalized/);
    }
  });
});
