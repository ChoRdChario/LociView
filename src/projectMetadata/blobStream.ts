import { NativeSha256 } from '../nativeGs/sha256';
import { yieldTask } from '../core/taskYield';

export interface BlobStreamLimits { readonly maxBlobBytes: number; readonly maxChunkBytes: number; readonly maxChunks: number }
export interface BlobDigest { readonly digest: string; readonly byteLength: number }
export class BlobStoreError extends Error {
  constructor(readonly code: 'invalid' | 'limit' | 'mismatch' | 'incomplete' | 'unverified' | 'corrupt' | 'busy') {
    super(`Blob storage: ${code}`); this.name = 'BlobStoreError';
  }
}

const throwIfAborted = (signal?: AbortSignal) => {
  if (signal?.aborted) throw signal.reason ?? new DOMException('Operation aborted', 'AbortError');
};

/** One pull at a time; never buffer a whole body or tee an unbounded stream. */
export function checkedBlobStream(input: ReadableStream<Uint8Array>, limits: BlobStreamLimits,
  complete: (digest: BlobDigest) => void, expected?: BlobDigest, signal?: AbortSignal,
  failed?: (error: unknown) => Promise<void>, onChunk?: (chunk: Uint8Array) => void): ReadableStream<Uint8Array> {
  return verifyChunks(input, limits, complete, expected, signal, failed, onChunk, false);
}

// Only the private splitter below can transfer ownership of native chunks.
function verifyChunks(input: ReadableStream<Uint8Array>, limits: BlobStreamLimits,
  complete: (digest: BlobDigest) => void, expected: BlobDigest | undefined, signal: AbortSignal | undefined,
  failed: ((error: unknown) => Promise<void>) | undefined, onChunk: ((chunk: Uint8Array) => void) | undefined,
  owned: boolean): ReadableStream<Uint8Array> {
  const reader = input.getReader(), hash = new NativeSha256();
  let byteLength = 0, chunks = 0, released = false, cancelled = false;
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  const release = () => { if (!released) { released = true; signal?.removeEventListener('abort', onAbort); reader.releaseLock(); } };
  signal?.addEventListener('abort', onAbort, { once: true });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        throwIfAborted(signal); if (cancelled) return; const r = await reader.read(); throwIfAborted(signal); if (cancelled) return;
        if (r.done) {
          const digest = { digest: hash.digestHex(), byteLength };
          if (expected && (digest.digest !== expected.digest || byteLength !== expected.byteLength)) throw new BlobStoreError('mismatch');
          complete(digest); controller.close(); release(); return;
        }
        if (!(r.value instanceof Uint8Array)) throw new BlobStoreError('invalid');
        if (expected && r.value.byteLength > expected.byteLength - byteLength) throw new BlobStoreError('mismatch');
        if (++chunks > limits.maxChunks || r.value.byteLength > limits.maxChunkBytes || r.value.byteLength > limits.maxBlobBytes - byteLength)
          throw new BlobStoreError('limit');
        // Own the whole raw chunk before any yield. Keep input budgets and the
        // consumer's chunk unchanged while giving large digests task boundaries.
        const chunk = owned ? r.value : new Uint8Array(r.value); let started = performance.now();
        for (let at = 0; at < chunk.length; at += 65_536) {
          hash.update(chunk.subarray(at, Math.min(at + 65_536, chunk.length)));
          if (at + 65_536 < chunk.length && performance.now() - started >= 8) {
            throwIfAborted(signal); if (cancelled) return;
            await yieldTask();
            throwIfAborted(signal); if (cancelled) return; started = performance.now();
          }
        }
        byteLength += chunk.byteLength; onChunk?.(chunk); controller.enqueue(chunk);
      } catch (error) {
        try { await reader.cancel(error); } catch { /* Preserve original failure. */ }
        release(); try { await failed?.(error); } catch { /* Original failure still rejects the stream. */ }
        controller.error(error);
      }
    },
    async cancel(reason) { cancelled = true; try { await reader.cancel(reason); } finally { release(); } },
  }, { highWaterMark: 0 });
}

/** Enforce raw read budgets/types and own/normalize raw chunks before downstream splitting. */
export function ownedBoundedBlobStream(input: ReadableStream<Uint8Array>, limits: BlobStreamLimits,
  expected: BlobDigest, signal?: AbortSignal, onComplete?: () => void): ReadableStream<Uint8Array> {
  const reader = input.getReader();
  let byteLength = 0, chunks = 0, released = false, cancelled = false;
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  const release = () => { if (!released) { released = true; signal?.removeEventListener('abort', onAbort); reader.releaseLock(); } };
  signal?.addEventListener('abort', onAbort, { once: true });
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        throwIfAborted(signal); if (cancelled) return;
        if (expected.byteLength > limits.maxBlobBytes) throw new BlobStoreError('limit');
        const r = await reader.read(); throwIfAborted(signal); if (cancelled) return;
        if (r.done) {
          if (byteLength !== expected.byteLength) throw new BlobStoreError('mismatch');
          onComplete?.(); controller.close(); release(); return;
        }
        if (!(r.value instanceof Uint8Array)) throw new BlobStoreError('invalid');
        if (r.value.byteLength > expected.byteLength - byteLength) throw new BlobStoreError('mismatch');
        if (++chunks > limits.maxChunks || r.value.byteLength > limits.maxChunkBytes || r.value.byteLength > limits.maxBlobBytes - byteLength)
          throw new BlobStoreError('limit');
        const chunk = new Uint8Array(r.value);
        if (chunk.byteLength !== r.value.byteLength) throw new BlobStoreError('invalid');
        byteLength += chunk.byteLength;
        controller.enqueue(chunk);
      } catch (error) {
        try { await reader.cancel(error); } catch { /* Preserve original failure. */ }
        release(); controller.error(error);
      }
    },
    async cancel(reason) { cancelled = true; try { await reader.cancel(reason); } finally { release(); } },
  }, { highWaterMark: 0 });
}

/** Verify an already captured immutable Blob via its native stream without extra chunk copies. */
export async function verifyStoredBlob(blob: Blob, limits: BlobStreamLimits, expected: BlobDigest,
  signal?: AbortSignal, failed?: (error: unknown) => Promise<void>): Promise<void> {
  const failMismatch = async (): Promise<never> => {
    const error = new BlobStoreError('mismatch');
    try { await failed?.(error); } catch { /* Original mismatch remains authoritative. */ }
    throw error;
  };
  throwIfAborted(signal);
  const nativeBlob = blob instanceof Blob ? Blob.prototype.slice.call(blob) : undefined;
  if (!nativeBlob || nativeBlob.size !== expected.byteLength) return failMismatch();
  if (nativeBlob.size > limits.maxBlobBytes) throw new BlobStoreError('limit');
  const maxChunks = Math.max(limits.maxChunks, Math.min(Number.MAX_SAFE_INTEGER, expected.byteLength + 1));
  const reader = Blob.prototype.stream.call(nativeBlob).getReader(), hash = new NativeSha256();
  const onAbort = () => { void reader.cancel(signal?.reason).catch(() => {}); };
  signal?.addEventListener('abort', onAbort, { once: true });
  let observed = 0, chunks = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      const r = await reader.read();
      throwIfAborted(signal);
      if (r.done) break;
      if (!(r.value instanceof Uint8Array)) throw new BlobStoreError('invalid');
      if (r.value.byteLength > expected.byteLength - observed) return failMismatch();
      if (++chunks > maxChunks || r.value.byteLength > limits.maxBlobBytes - observed) throw new BlobStoreError('limit');
      let started = performance.now();
      for (let at = 0; at < r.value.byteLength; at += 65_536) {
        hash.update(r.value.subarray(at, Math.min(at + 65_536, r.value.byteLength)));
        if (at + 65_536 < r.value.byteLength && performance.now() - started >= 8) {
          throwIfAborted(signal); await yieldTask(); throwIfAborted(signal); started = performance.now();
        }
      }
      observed += r.value.byteLength;
    }
    if (observed !== expected.byteLength || hash.digestHex() !== expected.digest) return failMismatch();
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try { await reader.cancel(); } catch { /* Preserve original verification failure. */ }
    reader.releaseLock();
  }
}

/** Stored files choose their own chunk partition. Split without copying a whole large chunk. */
export function storedBlobStream(input: ReadableStream<Uint8Array>, limits: BlobStreamLimits,
  expected: BlobDigest, complete: (digest: BlobDigest) => void, signal?: AbortSignal,
  failed?: (error: unknown) => Promise<void>): ReadableStream<Uint8Array> {
  const reader = input.getReader(); let pending: Uint8Array | null = null, at = 0, reads = 0, released = false;
  const maxChunks = Math.max(limits.maxChunks, Math.min(Number.MAX_SAFE_INTEGER, expected.byteLength + 1));
  const release = () => { if (!released) { released = true; reader.releaseLock(); } };
  const divided = new ReadableStream<Uint8Array>({
    async pull(c) {
      try {
        if (!pending) {
          if (++reads > maxChunks) throw new BlobStoreError('limit');
          const r = await reader.read(); if (r.done) { c.close(); release(); return; }
          if (!(r.value instanceof Uint8Array)) throw new BlobStoreError('invalid');
          // Borrow only the intrinsic byte range. A supplied subclass can
          // override accessors and even substitute a different slice via species.
          const proto = Uint8Array.prototype;
          pending = new Uint8Array(Reflect.get(proto, 'buffer', r.value),
            Reflect.get(proto, 'byteOffset', r.value), Reflect.get(proto, 'byteLength', r.value));
          at = 0;
        }
        const end = Math.min(at + limits.maxChunkBytes, pending.length);
        c.enqueue(pending.slice(at, end)); // one bounded, private copy before yielding
        at = end;
        if (at === pending.length) pending = null;
      } catch (error) { try { await reader.cancel(error); } catch { /* Preserve failure. */ } release(); c.error(error); }
    },
    async cancel(reason) { try { await reader.cancel(reason); } finally { pending = null; release(); } },
  }, { highWaterMark: 0 });
  return verifyChunks(divided, { ...limits, maxChunks }, complete, expected, signal, failed, undefined, true);
}
