const ROUND_CONSTANTS = new Int32Array([
  0x428a2f98 | 0, 0x71374491 | 0, 0xb5c0fbcf | 0, 0xe9b5dba5 | 0, 0x3956c25b | 0, 0x59f111f1 | 0, 0x923f82a4 | 0, 0xab1c5ed5 | 0,
  0xd807aa98 | 0, 0x12835b01 | 0, 0x243185be | 0, 0x550c7dc3 | 0, 0x72be5d74 | 0, 0x80deb1fe | 0, 0x9bdc06a7 | 0, 0xc19bf174 | 0,
  0xe49b69c1 | 0, 0xefbe4786 | 0, 0x0fc19dc6 | 0, 0x240ca1cc | 0, 0x2de92c6f | 0, 0x4a7484aa | 0, 0x5cb0a9dc | 0, 0x76f988da | 0,
  0x983e5152 | 0, 0xa831c66d | 0, 0xb00327c8 | 0, 0xbf597fc7 | 0, 0xc6e00bf3 | 0, 0xd5a79147 | 0, 0x06ca6351 | 0, 0x14292967 | 0,
  0x27b70a85 | 0, 0x2e1b2138 | 0, 0x4d2c6dfc | 0, 0x53380d13 | 0, 0x650a7354 | 0, 0x766a0abb | 0, 0x81c2c92e | 0, 0x92722c85 | 0,
  0xa2bfe8a1 | 0, 0xa81a664b | 0, 0xc24b8b70 | 0, 0xc76c51a3 | 0, 0xd192e819 | 0, 0xd6990624 | 0, 0xf40e3585 | 0, 0x106aa070 | 0,
  0x19a4c116 | 0, 0x1e376c08 | 0, 0x2748774c | 0, 0x34b0bcb5 | 0, 0x391c0cb3 | 0, 0x4ed8aa4a | 0, 0x5b9cca4f | 0, 0x682e6ff3 | 0,
  0x748f82ee | 0, 0x78a5636f | 0, 0x84c87814 | 0, 0x8cc70208 | 0, 0x90befffa | 0, 0xa4506ceb | 0, 0xbef9a3f7 | 0, 0xc67178f2 | 0,
]);

/** Incremental SHA-256 for native streams and the nonactivated S1 body store. */
export class NativeSha256 {
  private readonly state = new Int32Array([
    0x6a09e667 | 0, 0xbb67ae85 | 0, 0x3c6ef372 | 0, 0xa54ff53a | 0,
    0x510e527f | 0, 0x9b05688c | 0, 0x1f83d9ab | 0, 0x5be0cd19 | 0,
  ]);
  private readonly pending = new Uint8Array(64);
  // Reuse one schedule for the entire stream. Allocating 64 words per block
  // would create millions of short-lived objects for a representative GS.
  private readonly words = new Int32Array(64);
  private pendingLength = 0;
  private byteLengthLo = 0;
  private byteLengthHi = 0;
  private finished = false;

  update(input: Uint8Array): void {
    if (this.finished) throw new Error('native sha256: digest already finalized');
    const n = input.byteLength;
    const nextLo = (this.byteLengthLo + n) >>> 0;
    if (nextLo < this.byteLengthLo) this.byteLengthHi = (this.byteLengthHi + 1) >>> 0;
    this.byteLengthLo = nextLo;
    let offset = 0;
    if (this.pendingLength > 0) {
      const take = 64 - this.pendingLength;
      if (n < take) {
        this.pending.set(input, this.pendingLength);
        this.pendingLength += n;
        return;
      }
      this.pending.set(input.subarray(0, take), this.pendingLength);
      this.compress(this.pending, 0);
      this.pendingLength = 0;
      offset = take;
    }
    for (; offset + 64 <= n; offset += 64) {
      this.compress(input, offset);
    }
    if (offset < n) {
      const rest = input.subarray(offset);
      this.pending.set(rest, 0);
      this.pendingLength = rest.byteLength;
    }
  }

  digestHex(): string {
    if (this.finished) throw new Error('native sha256: digest already finalized');
    this.finished = true;
    const tail = new Uint8Array(this.pendingLength < 56 ? 64 : 128);
    tail.set(this.pending.subarray(0, this.pendingLength));
    tail[this.pendingLength] = 0x80;
    const bitHi = ((this.byteLengthHi << 3) | (this.byteLengthLo >>> 29)) >>> 0;
    const bitLo = (this.byteLengthLo << 3) >>> 0;
    const bitEnd = tail.byteLength;
    tail[bitEnd - 8] = (bitHi >>> 24) & 0xff;
    tail[bitEnd - 7] = (bitHi >>> 16) & 0xff;
    tail[bitEnd - 6] = (bitHi >>> 8) & 0xff;
    tail[bitEnd - 5] = bitHi & 0xff;
    tail[bitEnd - 4] = (bitLo >>> 24) & 0xff;
    tail[bitEnd - 3] = (bitLo >>> 16) & 0xff;
    tail[bitEnd - 2] = (bitLo >>> 8) & 0xff;
    tail[bitEnd - 1] = bitLo & 0xff;
    this.compress(tail, 0);
    if (bitEnd === 128) this.compress(tail, 64);
    const state = this.state;
    return (
      (state[0]! >>> 0).toString(16).padStart(8, '0') +
      (state[1]! >>> 0).toString(16).padStart(8, '0') +
      (state[2]! >>> 0).toString(16).padStart(8, '0') +
      (state[3]! >>> 0).toString(16).padStart(8, '0') +
      (state[4]! >>> 0).toString(16).padStart(8, '0') +
      (state[5]! >>> 0).toString(16).padStart(8, '0') +
      (state[6]! >>> 0).toString(16).padStart(8, '0') +
      (state[7]! >>> 0).toString(16).padStart(8, '0')
    );
  }

  private compress(block: Uint8Array, blockOffset: number): void {
    const words = this.words;
    const k = ROUND_CONSTANTS;
    const state = this.state;
    for (let index = 0; index < 16; index += 1) {
      const o = blockOffset + (index << 2);
      words[index] = (block[o]! << 24) | (block[o + 1]! << 16) | (block[o + 2]! << 8) | block[o + 3]!;
    }
    for (let index = 16; index < 64; index += 1) {
      const w15 = words[index - 15]!;
      const w2 = words[index - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) | 0;
    }

    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;

    for (let i = 0; i < 64; i += 8) {
      let t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + (g ^ (e & (f ^ g))) + k[i]! + words[i]!) | 0;
      let t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) | (c & (a | b)))) | 0;
      d = (d + t1) | 0;
      h = (t1 + t2) | 0;

      t1 = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7))) + (f ^ (d & (e ^ f))) + k[i + 1]! + words[i + 1]!) | 0;
      t2 = ((((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10))) + ((h & a) | (b & (h | a)))) | 0;
      c = (c + t1) | 0;
      g = (t1 + t2) | 0;

      t1 = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7))) + (e ^ (c & (d ^ e))) + k[i + 2]! + words[i + 2]!) | 0;
      t2 = ((((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10))) + ((g & h) | (a & (g | h)))) | 0;
      b = (b + t1) | 0;
      f = (t1 + t2) | 0;

      t1 = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7))) + (d ^ (b & (c ^ d))) + k[i + 3]! + words[i + 3]!) | 0;
      t2 = ((((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10))) + ((f & g) | (h & (f | g)))) | 0;
      a = (a + t1) | 0;
      e = (t1 + t2) | 0;

      t1 = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7))) + (c ^ (a & (b ^ c))) + k[i + 4]! + words[i + 4]!) | 0;
      t2 = ((((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10))) + ((e & f) | (g & (e | f)))) | 0;
      h = (h + t1) | 0;
      d = (t1 + t2) | 0;

      t1 = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7))) + (b ^ (h & (a ^ b))) + k[i + 5]! + words[i + 5]!) | 0;
      t2 = ((((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10))) + ((d & e) | (f & (d | e)))) | 0;
      g = (g + t1) | 0;
      c = (t1 + t2) | 0;

      t1 = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7))) + (a ^ (g & (h ^ a))) + k[i + 6]! + words[i + 6]!) | 0;
      t2 = ((((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10))) + ((c & d) | (e & (c | d)))) | 0;
      f = (f + t1) | 0;
      b = (t1 + t2) | 0;

      t1 = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7))) + (h ^ (f & (g ^ h))) + k[i + 7]! + words[i + 7]!) | 0;
      t2 = ((((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10))) + ((b & c) | (d & (b | c)))) | 0;
      e = (e + t1) | 0;
      a = (t1 + t2) | 0;
    }

    state[0] = (state[0]! + a) | 0;
    state[1] = (state[1]! + b) | 0;
    state[2] = (state[2]! + c) | 0;
    state[3] = (state[3]! + d) | 0;
    state[4] = (state[4]! + e) | 0;
    state[5] = (state[5]! + f) | 0;
    state[6] = (state[6]! + g) | 0;
    state[7] = (state[7]! + h) | 0;
  }
}

export interface NativeStreamDigest {
  readonly byteLength: number;
  readonly sha256: string;
}

export function digestNativeBytes(bytes: Uint8Array): NativeStreamDigest {
  const hash = new NativeSha256();
  hash.update(bytes);
  return { byteLength: bytes.byteLength, sha256: hash.digestHex() };
}

/** Only for callers already holding the complete bounded input. Do not buffer a stream for this. */
export async function hashOwnedBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return digestNativeBytes(bytes).sha256;
  const digest = new Uint8Array(await subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function digestNativeStream(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<NativeStreamDigest> {
  const reader = stream.getReader();
  const hash = new NativeSha256();
  let byteLength = 0;
  try {
    while (true) {
      if (signal?.aborted) throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
      const result = await reader.read();
      if (result.done) break;
      hash.update(result.value);
      byteLength += result.value.byteLength;
      if (!Number.isSafeInteger(byteLength)) throw new Error('native sha256: byte length exceeds safe integer range');
    }
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {
      // The original stream/digest failure remains authoritative.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
  return { byteLength, sha256: hash.digestHex() };
}

export function hashingNativeStream(
  stream: ReadableStream<Uint8Array>,
  onComplete: (digest: NativeStreamDigest) => void,
): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  const hash = new NativeSha256();
  let byteLength = 0;
  let released = false;
  const release = (): void => {
    if (released) return;
    released = true;
    reader.releaseLock();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const result = await reader.read();
        if (result.done) {
          onComplete({ byteLength, sha256: hash.digestHex() });
          controller.close();
          release();
          return;
        }
        const chunk = new Uint8Array(result.value);
        hash.update(chunk);
        byteLength += chunk.byteLength;
        if (!Number.isSafeInteger(byteLength)) throw new Error('native sha256: byte length exceeds safe integer range');
        controller.enqueue(chunk);
      } catch (error) {
        try {
          await reader.cancel(error);
        } catch {
          // The original stream failure remains authoritative.
        }
        release();
        controller.error(error);
      }
    },
    async cancel(reason) {
      try {
        await reader.cancel(reason);
      } finally {
        release();
      }
    },
  });
}
