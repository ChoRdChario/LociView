import { hashOwnedBytes, NativeSha256 } from '../nativeGs/sha256';
import { yieldTask } from '../core/taskYield';
import { PACKAGE_LIMITS as L, type Entry } from './contract';
import { checkPackageEntryTable, readManifestControl, PackageControlError, type ManifestControl } from './manifest';
import { ZipCrc32, rejectNestedZip, checkAbort } from './zipChecks';

const fail = (code: string): never => { throw new PackageControlError(code); };
const chunkBytes = 65_536, nativeBlockBytes = 1_048_576;
interface ZipEntry { readonly path: string; readonly byteLength: number; readonly crc32: number; readonly offset: number }
const view = (b: Uint8Array) => new DataView(b.buffer, b.byteOffset, b.byteLength);
function name(bytes: Uint8Array): string {
  if (!bytes.length || bytes.length > 128 || bytes.some(b => b < 0x21 || b > 0x7e)) return fail('zip-name');
  return new TextDecoder().decode(bytes);
}

/** One sequential inspector's bounded native Blob ranges; never whole-archive arrayBuffer. */
class Ranges {
  reads = 0; headerBytes = 0; private buffering = false;
  constructor(readonly file: Blob, readonly signal?: AbortSignal, private readonly owner?: () => void,
    readonly track?: (read: Promise<unknown>) => void) {}
  assertLive() { this.owner?.(); checkAbort(this.signal); }
  private chargeHeader(count: number) {
    if ((this.headerBytes += count) > L.containerMetadataBytes) return fail('zip-header-budget');
  }
  private chargeReads(count: number) {
    if ((this.reads += count) > L.packageChunks) return fail('zip-read-budget');
  }
  async read(at: number, count: number, header = false): Promise<Uint8Array> {
    this.assertLive();
    if (![at, count].every(n => Number.isSafeInteger(n) && n >= 0) || count > chunkBytes || at > this.file.size - count) return fail('zip-range');
    this.chargeReads(1);
    if (header) this.chargeHeader(count);
    const bytes = new Uint8Array(await this.file.slice(at, at + count).arrayBuffer()); this.assertLive();
    if (bytes.length !== count) return fail('zip-short-read');
    return bytes;
  }
  async readRange(at: number, total: number, header = false): Promise<Uint8Array> {
    this.assertLive();
    if (![at, total].every(n => Number.isSafeInteger(n) && n >= 0) || total > L.containerMetadataBytes || at > this.file.size - total) return fail('zip-range');
    if (total <= chunkBytes) return this.read(at, total, header);
    const out = new Uint8Array(total);
    for (let pos = 0; pos < total; pos += chunkBytes) out.set(await this.read(at + pos, Math.min(chunkBytes, total - pos), header), pos);
    return out;
  }
  private async scanSlice(block: Uint8Array, baseOffset: number, consume: (bytes: Uint8Array, at: number) => void) {
    let started = performance.now();
    for (let offset = 0; offset < block.length; offset += chunkBytes) {
      checkAbort(this.signal);
      consume(block.subarray(offset, Math.min(offset + chunkBytes, block.length)), baseOffset + offset);
      if (offset + chunkBytes < block.length && performance.now() - started >= 8) {
        this.assertLive(); await yieldTask(); this.assertLive(); started = performance.now();
      }
    }
  }
  /** Keep all header/control physical reads <= 64 KiB; coalesce only small non-control entries (<= 64 KiB total). */
  async inspectEntry(entry: ZipEntry, checkLocal: (local: Uint8Array) => void, checkDescriptor: (descriptor: Uint8Array) => void,
    consume: (bytes: Uint8Array, first: boolean, offset: number) => void, onHeader: (bytes: Uint8Array) => void, onDescriptor: (bytes: Uint8Array) => void): Promise<void> {
    const localLen = 30 + entry.path.length, localAt = entry.offset - localLen, descriptorAt = entry.offset + entry.byteLength;
    const totalBytes = localLen + entry.byteLength + 16;
    const isControl = entry.path === 'manifest.json' || entry.path === 'manifest.sha256' ||
      entry.path === 'protected-inventory.json' || entry.path === 'exchange-bases.json' ||
      entry.path.startsWith('base-evidence/');
    const logicalPayloadReads = Math.ceil(entry.byteLength / chunkBytes);
    if (logicalPayloadReads > L.streamChunks) return fail('zip-stream-budget');
    if (!isControl && totalBytes <= chunkBytes) {
      this.assertLive();
      if (localAt < 0 || localAt > this.file.size - totalBytes) return fail('zip-range');
      this.chargeHeader(localLen + 16);
      this.chargeReads(1);
      const block = new Uint8Array(await this.file.slice(localAt, localAt + totalBytes).arrayBuffer());
      this.assertLive(); if (block.length !== totalBytes) return fail('zip-short-read');
      const localBytes = block.subarray(0, localLen), payloadBytes = block.subarray(localLen, localLen + entry.byteLength),
        descriptorBytes = block.subarray(localLen + entry.byteLength, totalBytes);
      checkLocal(localBytes); checkDescriptor(descriptorBytes);
      onHeader(localBytes);
      await this.scanSlice(payloadBytes, 0, (slice, at) => consume(slice, at === 0, at));
      onDescriptor(descriptorBytes);
      return;
    }
    const localBytes = await this.readRange(localAt, localLen, true);
    checkLocal(localBytes); onHeader(localBytes);
    const blockLimit = isControl ? chunkBytes : nativeBlockBytes;
    for (let at = 0; at < entry.byteLength; at += blockLimit) {
      this.assertLive();
      const count = Math.min(blockLimit, entry.byteLength - at), logicalReads = Math.ceil(count / chunkBytes);
      if (at + count > this.file.size - entry.offset) return fail('zip-range');
      this.chargeReads(logicalReads);
      const block = new Uint8Array(await this.file.slice(entry.offset + at, entry.offset + at + count).arrayBuffer());
      this.assertLive(); if (block.length !== count) return fail('zip-short-read');
      await this.scanSlice(block, at, (slice, pos) => consume(slice, pos === 0, pos));
      if (at + count < entry.byteLength) await new Promise<void>(resolve => setTimeout(resolve, 0));
    }
    const descriptorBytes = await this.read(descriptorAt, 16, true);
    checkDescriptor(descriptorBytes); onDescriptor(descriptorBytes);
  }
  async bytes(entry: ZipEntry, max: number, signal?: AbortSignal): Promise<Uint8Array> {
    if (!Number.isSafeInteger(max) || max < 0 || entry.byteLength > max || max > L.sourceBytes) return fail('zip-buffer-budget');
    this.assertLive(); checkAbort(signal);
    if (this.buffering) return fail('zip-buffer-busy');
    this.buffering = true;
    try {
      const bytes = new Uint8Array(entry.byteLength);
      for (let at = 0; at < bytes.length; at += chunkBytes) {
        checkAbort(signal);
        bytes.set(await this.read(entry.offset + at, Math.min(chunkBytes, bytes.length - at)), at);
        checkAbort(signal);
      }
      return bytes;
    } finally { this.buffering = false; }
  }
}

/** Exact ZIP/control/payload integrity only. No profile, source-DAG or import authority. */
export class PackageArchive {
  readonly kind = 'package-archive-integrity';
  private constructor(private readonly ranges: Ranges, private readonly entries: readonly ZipEntry[], readonly control: ManifestControl,
    readonly byteLength: number, readonly sha256: string) { Object.freeze(this); }

  /** Immutable native range view; downstream decoders/staging retain their own admission limits. */
  entryBlob(path: string): Blob {
    this.ranges.assertLive();
    const entry = this.entries.find(e => e.path === path); if (!entry) return fail('zip-entry-missing');
    return this.ranges.file.slice(entry.offset, entry.offset + entry.byteLength);
  }
  /** The same immutable native input whose whole-container proof this owns. */
  sourceSnapshot(): Blob {
    this.ranges.assertLive();
    return Blob.prototype.slice.call(this.ranges.file, 0, this.byteLength);
  }
  /** Reparse captured controls; reuse only this captured input's payload proof. */
  async reopenCapturedControl(): Promise<PackageArchive> {
    const control = readManifestControl(await this.entryBytes('manifest.json', L.controlBytes), await this.entryBytes('manifest.sha256', 64));
    if (control.archiveByteLength !== this.byteLength || control.entries.length !== this.entries.length ||
      this.entries.some((entry, i) => entry.path !== control.entries[i]!.path || entry.byteLength !== control.entries[i]!.byteLength)) return fail('entry-table');
    return new PackageArchive(this.ranges, this.entries, control, this.byteLength, this.sha256);
  }
  /** Internal operation-owned payload proof; independent bounded reads, never a disk/path cache. */
  async scopedCapturedRead(assertOwner: () => void, track?: (read: Promise<unknown>) => void): Promise<PackageArchive> {
    this.ranges.assertLive(); assertOwner();
    // A derived view may narrow its owner; it cannot erase its parent's lifetime or drain.
    const ranges = new Ranges(this.ranges.file, this.ranges.signal, () => { this.ranges.assertLive(); assertOwner(); }, read => {
      this.ranges.track?.(read); if (track && track !== this.ranges.track) track(read);
    });
    return new PackageArchive(ranges, this.entries, this.control, this.byteLength, this.sha256).reopenCapturedControl();
  }
  async entryBytes(path: string, max: number, signal?: AbortSignal): Promise<Uint8Array> {
    const entry = this.entries.find(e => e.path === path); if (!entry) return fail('zip-entry-missing');
    const read = this.ranges.bytes(entry, max, signal); this.ranges.track?.(read); return read;
  }

  static async inspect(input: Blob, signal?: AbortSignal): Promise<PackageArchive> {
    checkAbort(signal);
    if (!(input instanceof Blob) || input.size < 22 || input.size > L.archiveBytes) return fail('zip-size');
    const file = input.slice(0, input.size), ranges = new Ranges(file, signal);
    const endBytes = await ranges.read(file.size - 22, 22, true), end = view(endBytes);
    if (end.getUint32(0, true) !== 0x06054b50 || end.getUint16(4, true) || end.getUint16(6, true) || end.getUint16(20, true)) return fail('zip-eocd');
    const count = end.getUint16(8, true), centralSize = end.getUint32(12, true), centralAt = end.getUint32(16, true);
    if (count < 2 || count > L.entryCount || count !== end.getUint16(10, true) || centralSize > L.containerMetadataBytes ||
      centralAt + centralSize !== file.size - 22) return fail('zip-central-range');
    const centralBytes = await ranges.readRange(centralAt, centralSize, true);
    const entries: ZipEntry[] = [], names = new Set<string>(); let at = 0, localAt = 0;
    for (let i = 0; i < count; i++) {
      if (at + 46 > centralSize) return fail('zip-central-range');
      const central = view(centralBytes.subarray(at, at + 46)), length = central.getUint16(28, true);
      if (central.getUint32(0, true) !== 0x02014b50 || central.getUint16(4, true) !== 20 || central.getUint16(6, true) !== 20 ||
        central.getUint16(8, true) !== 0x0808 || central.getUint16(10, true) || central.getUint16(12, true) || central.getUint16(14, true) !== 33 ||
        !length || length > 128 || central.getUint16(30, true) || central.getUint16(32, true) || central.getUint16(34, true) ||
        central.getUint16(36, true) || central.getUint32(38, true) || central.getUint32(42, true) !== localAt) return fail('zip-central');
      const size = central.getUint32(24, true), crc32 = central.getUint32(16, true);
      if (size !== central.getUint32(20, true) || size > L.payloadBytes) return fail('zip-entry-size');
      if (at + 46 + length > centralSize) return fail('zip-central-range');
      const path = name(centralBytes.subarray(at + 46, at + 46 + length));
      if (names.has(path)) return fail('zip-duplicate'); names.add(path);
      const offset = localAt + 30 + length, descriptorAt = offset + size;
      if (descriptorAt + 16 > centralAt) return fail('zip-overlap');
      entries.push(Object.freeze({ path, byteLength: size, crc32, offset }));
      localAt = descriptorAt + 16; at += 46 + length;
    }
    if (localAt !== centralAt || at !== centralSize) return fail('zip-gap');
    if (entries[0]!.path !== 'manifest.json' || entries[1]!.path !== 'manifest.sha256') return fail('zip-control-order');
    if (entries[0]!.byteLength > L.controlBytes || entries[1]!.byteLength > 64) return fail('zip-buffer-budget');
    const observed: Entry[] = [], archiveHash = new NativeSha256();
    const checkLocal = (entry: ZipEntry) => (localBytes: Uint8Array) => {
      const local = view(localBytes), length = entry.path.length;
      if (local.getUint32(0, true) !== 0x04034b50 || local.getUint16(4, true) !== 20 || local.getUint16(6, true) !== 0x0808 ||
        local.getUint16(8, true) || local.getUint16(10, true) || local.getUint16(12, true) !== 33 || local.getUint32(14, true) ||
        local.getUint32(18, true) || local.getUint32(22, true) || local.getUint16(26, true) !== length || local.getUint16(28, true) ||
        name(localBytes.subarray(30, 30 + length)) !== entry.path) fail('zip-local');
    };
    const checkDescriptor = (entry: ZipEntry) => (descriptorBytes: Uint8Array) => {
      const descriptor = view(descriptorBytes);
      if (descriptor.getUint32(0, true) !== 0x08074b50 || descriptor.getUint32(4, true) !== entry.crc32 ||
        descriptor.getUint32(8, true) !== entry.byteLength || descriptor.getUint32(12, true) !== entry.byteLength) fail('zip-descriptor');
    };
    const inspectOne = async (entry: ZipEntry, target?: Uint8Array) => {
      const crc = new ZipCrc32(), hash = new NativeSha256();
      let whole: Promise<string> | undefined;
      const scan = ranges.inspectEntry(entry, checkLocal(entry), checkDescriptor(entry), (bytes, first, offset) => {
        if (first && entry.path.startsWith('blobs/')) rejectNestedZip(bytes);
        if (target) target.set(bytes, offset);
        // Only a complete, dedicated native payload block qualifies. Headers,
        // partial blocks and the archive itself still use streaming checks.
        if (first && entry.path.startsWith('blobs/') && !bytes.byteOffset && bytes.buffer instanceof ArrayBuffer &&
            bytes.buffer.byteLength === entry.byteLength && entry.byteLength <= nativeBlockBytes) {
          // Hash this owned block while the logical scan continues. Observe
          // rejection immediately, but preserve format and CRC error priority.
          whole = hashOwnedBytes(new Uint8Array(bytes.buffer));
          void whole.catch(() => {});
        }
        if (!whole) hash.update(bytes);
        crc.update(bytes); archiveHash.update(bytes);
      }, bytes => archiveHash.update(bytes), bytes => archiveHash.update(bytes));
      try {
        await scan;
        if (crc.digest() !== entry.crc32) return fail('zip-crc');
      } catch (error) {
        await whole?.catch(() => {});
        throw error;
      }
      const sha256 = whole ? await whole : hash.digestHex();
      ranges.assertLive();
      observed.push({ path: entry.path, byteLength: entry.byteLength, sha256 });
    };
    const manifest = new Uint8Array(entries[0]!.byteLength), checksum = new Uint8Array(entries[1]!.byteLength);
    await inspectOne(entries[0]!, manifest);
    await inspectOne(entries[1]!, checksum);
    const control = readManifestControl(manifest, checksum);
    if (control.entries.length !== entries.length || control.archiveByteLength !== file.size) return fail('entry-table');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i]!, expected = control.entries[i]!;
      if (entry.path !== expected.path || entry.byteLength !== expected.byteLength) return fail('entry-table');
    }
    for (let i = 2; i < entries.length; i++) await inspectOne(entries[i]!);
    checkPackageEntryTable(control, observed, file.size);
    archiveHash.update(centralBytes);
    archiveHash.update(endBytes);
    checkAbort(signal);
    return new PackageArchive(ranges, Object.freeze(entries), control, file.size, archiveHash.digestHex());
  }
}
