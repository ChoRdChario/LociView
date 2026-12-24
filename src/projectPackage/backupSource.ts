import type { MetadataProjectSession, MetadataSessionRead } from '../projectMetadata/session';
import { ProjectMetadataSource, type MetadataLimits, type MetadataProof } from '../projectMetadata/source';
import type { OriginBlobStore, StoredBlobRef } from '../projectMetadata/blobStore';
import { checkedBlobStream } from '../projectMetadata/blobStream';
import type { WorkspaceBaseStore } from './workspaceBases';
import { PACKAGE_LIMITS as L } from './contract';
import { packageByteHash, PackageControlError } from './manifest';
import { packageSourceLimits } from './contributionEvidence';
import { backupEncode, backupEvidenceRefs, readBackupBases, inspectBackupOriginals, openBackupSource, type BackupEvidenceBytes } from './backupEvidence';
import { workspaceInputChunks } from './workspaceArchive';
import { checkAbort } from './zipChecks';

const fail = (code: string): never => { throw new PackageControlError(code); };
const equal = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);
type Description = Awaited<ReturnType<typeof inspectBackupOriginals>>;
type PresentBody = (store: Pick<OriginBlobStore, 'openReadOnly'>, ref: StoredBlobRef) => boolean;

/** Owned original backup inputs, not proof of complete bodies or a saved file.
 * Body verification timing belongs to each factory; writers verify independently. */
export class BackupSourceCapture {
  readonly kind = 'backup-source-capture';
  // Present only between confirmation of a manual checkpoint and creation
  // of its job. A restored or standalone capture cannot supply this binding.
  #checkpoint?: { active(): void; length: number; digest: string; limits: Uint8Array; proof: Uint8Array };
  static takeCheckpointSource(capture: BackupSourceCapture, bytes: Uint8Array, proof: MetadataProof, limits: MetadataLimits) {
    const checked = capture.#checkpoint;
    if (!checked) return;
    capture.#checkpoint = undefined;
    checked.active();
    if (!equal(checked.limits, backupEncode(packageSourceLimits(limits)))) return;
    if (bytes.length !== checked.length || packageByteHash(bytes) !== checked.digest ||
        !equal(checked.proof, backupEncode(proof))) return fail('backup-source-mismatch');
    return capture.source;
  }
  private constructor(private readonly bytes: Uint8Array, private readonly tableBytes: Uint8Array,
    private readonly evidence: readonly BackupEvidenceBytes[], readonly source: ProjectMetadataSource,
    readonly publication: string | null, readonly description: Description) { Object.freeze(this); }
  get token() { return this.source.token; }
  get proof() { return this.source.proof; }
  get targetHeads() { return this.source.heads; }
  get blobs() { return this.description.blobs; }
  get bodyRefs() { return this.description.bodyRefs; }
  get summary() { return this.description.summary; }
  /** Descriptors/loaders keep the writer from cloning the whole original set again. */
  originals() {
    const fixed = [{ path: 'metadata.am', bytes: this.bytes },
      { path: 'protected-inventory.json', bytes: backupEncode(this.description.inventory) },
      { path: 'exchange-bases.json', bytes: this.tableBytes },
      ...this.evidence.map(e => ({ path: `base-evidence/sha256/${e.reference.sha256}`, bytes: e.bytes }))];
    return fixed.map(e => Object.freeze({ path: e.path, byteLength: e.bytes.length, sha256: packageByteHash(e.bytes), read: () => e.bytes.slice() }));
  }
  static async prepare(session: Pick<MetadataProjectSession, 'read'>, expectedToken: string,
    bases: Pick<WorkspaceBaseStore, 'snapshot' | 'readEvidence'>, store: Pick<OriginBlobStore, 'openReadOnly'>,
    limits: MetadataLimits, signal?: AbortSignal) {
    return this.prepareOwned({ session, bases }, expectedToken, store, limits, 'full', signal);
  }
  /** Ordinary manual output only: observe receipts/existence/size here, then let
   * the output writer verify every fixed expected body before file completion. */
  static async prepareManualOutput(session: Pick<MetadataProjectSession, 'read'>, expectedToken: string,
    bases: Pick<WorkspaceBaseStore, 'snapshot' | 'readEvidence'>, store: Pick<OriginBlobStore, 'openReadOnly'>,
    limits: MetadataLimits, signal?: AbortSignal) {
    return this.prepareOwned({ session, bases }, expectedToken, store, limits, 'manual-output-preflight', signal);
  }
  private static ready(read: MetadataSessionRead, expectedToken: string) {
    if (read.state !== 'ready' || !read.source || !read.publication || read.source.token !== expectedToken ||
      read.provider?.kind !== 'scene-provider' || read.provider.token !== expectedToken) return fail('backup-not-ready');
    return { source: read.source, publication: read.publication };
  }
  /** Planning owns the originals, but cannot be used as a captured output.
   * Resolve all current and historical body references at the final preflight. */
  static async prepareCheckpointInput(read: MetadataSessionRead, expectedToken: string,
    store: OriginBlobStore, limits: MetadataLimits, assertOwner: () => void, signal?: AbortSignal) {
    const active = () => { checkAbort(signal); assertOwner(); };
    active();
    const before = this.ready(read, expectedToken);
    const bytes = before.source.encodeFullSource();
    const bound = packageSourceLimits(limits);
    const { source, describe } = openBackupSource(bytes, before.source.proof, bound);
    const checkpoint = { active, length: bytes.length, digest: packageByteHash(bytes),
      limits: backupEncode(bound), proof: backupEncode(source.proof) };
    let used = false;
    return { confirm: async (present: PresentBody, input: Awaited<ReturnType<WorkspaceBaseStore['snapshotWithEvidence']>>) => {
      active();
      if (used) return fail('backup-plan-consumed');
      used = true;
      const { table, evidence } = input;
      const encoded = backupEncode(table);
      const description = await describe(encoded, evidence, limits, signal);
      active();
      await this.checkPresence(description, store, signal, present);
      active();
      const capture = new BackupSourceCapture(bytes, encoded, evidence, source, before.publication, description);
      capture.#checkpoint = checkpoint;
      return capture;
    } };
  }
  private static async prepareOwned(input:
    { session: Pick<MetadataProjectSession, 'read'>; bases: Pick<WorkspaceBaseStore, 'snapshot' | 'readEvidence'> },
    expectedToken: string, store: Pick<OriginBlobStore, 'openReadOnly'>,
    limits: MetadataLimits, bodyCheck: 'full' | 'manual-output-preflight', signal?: AbortSignal) {
    checkAbort(signal); const before = this.ready(await input.session.read(), expectedToken); checkAbort(signal);
    const bytes = before.source.encodeFullSource(), source = ProjectMetadataSource.fromFullSource(bytes, before.source.proof, packageSourceLimits(limits));
    const { bases } = input;
    const tableBytes = backupEncode(await bases.snapshot()); checkAbort(signal);
    const { table } = readBackupBases(tableBytes, source.proof), evidence: BackupEvidenceBytes[] = [];
    for (const reference of backupEvidenceRefs(table)) {
      evidence.push({ reference, bytes: (await bases.readEvidence(reference)).slice() }); checkAbort(signal);
    }
    const result = await this.collect(bytes, source, tableBytes, evidence, before.publication, store, limits, bodyCheck, signal);
    if (!equal(tableBytes, backupEncode(await bases.snapshot()))) fail('backup-bases-changed');
    const after = this.ready(await input.session.read(), expectedToken); checkAbort(signal);
    if (before.publication !== after.publication) fail('backup-publication-changed'); return result;
  }
  /** Caller originals copied before the first await. No current Session assertion. */
  static restore(bytes: Uint8Array, proof: MetadataProof, token: string, tableBytes: Uint8Array,
    evidence: readonly BackupEvidenceBytes[], store: Pick<OriginBlobStore, 'openReadOnly'>, limits: MetadataLimits, signal?: AbortSignal) {
    checkAbort(signal);
    if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > Math.min(limits.maxTotalBytes, L.sourceBytes) ||
      !(tableBytes instanceof Uint8Array) || !tableBytes.length || tableBytes.length > L.controlBytes ||
      !Array.isArray(evidence) || evidence.length > L.baseEvidenceCount) return fail('backup-original-budget');
    const owned = bytes.slice(), source = ProjectMetadataSource.fromFullSource(owned, proof, packageSourceLimits(limits));
    if (source.token !== token) return fail('backup-source-mismatch');
    // Validate finite declarations before cloning any evidence buffer.
    const table = tableBytes.slice(), refs = backupEvidenceRefs(readBackupBases(table, source.proof).table);
    if (evidence.length !== refs.length) return fail('backup-evidence-union');
    if (!equal(backupEncode(evidence.map(e => e.reference)), backupEncode(refs))) return fail('backup-evidence-union');
    const copies = evidence.map((e, i) => { if (!(e.bytes instanceof Uint8Array) || e.bytes.length !== refs[i]!.byteLength) return fail('backup-evidence-size');
      return { reference: refs[i]!, bytes: e.bytes.slice() }; });
    return this.collect(owned, source, table, copies, null, store, limits, 'full', signal);
  }
  private static async checkPresence(description: Description,
    store: Pick<OriginBlobStore, 'openReadOnly'> & Partial<Pick<OriginBlobStore, 'assertReadSize'>>,
    signal?: AbortSignal, present?: PresentBody) {
    const refs = new Map(description.bodyRefs.map(r => [r.digest, r]));
    const entries = description.blobs;
    if (entries.length) {
      let next = 0, failed = false, failure: unknown;
      const workers = Array.from({ length: Math.min(4, entries.length) }, async () => {
        while (!failed) {
          const index = next++;
          if (index >= entries.length) return;
          const entry = entries[index]!;
          try {
            checkAbort(signal);
            const ref = refs.get(entry.sha256)!, ceiling = { maxBlobBytes: L.blobBytes, maxChunkBytes: L.chunkBytes, maxChunks: L.streamChunks };
            if (store.assertReadSize && ref.byteLength === entry.byteLength && present?.(store, ref)) {
              store.assertReadSize(ref, ceiling);
              continue;
            }
            const file = await store.openReadOnly(ref, ceiling);
            checkAbort(signal);
            if (file.size !== entry.byteLength) fail('backup-body-size');
          } catch (error) { if (!failed) { failed = true; failure = error; } return; }
        }
      });
      await Promise.all(workers);
      if (failed) throw failure;
    }
    checkAbort(signal);
  }
  private static async collect(bytes: Uint8Array, source: ProjectMetadataSource, table: Uint8Array, evidence: readonly BackupEvidenceBytes[],
    publication: string | null, store: Pick<OriginBlobStore, 'openReadOnly'> & Partial<Pick<OriginBlobStore, 'assertReadSize'>>, limits: MetadataLimits,
    bodyCheck: 'full' | 'manual-output-preflight', signal?: AbortSignal) {
    const description = await inspectBackupOriginals(source, table, evidence, limits, signal);
    if (bodyCheck === 'manual-output-preflight') {
      await this.checkPresence(description, store, signal);
      return new BackupSourceCapture(bytes, table, evidence, source, publication, description);
    }
    const refs = new Map(description.bodyRefs.map(r => [r.digest, r]));
    const streamLimits = { maxBlobBytes: L.blobBytes, maxChunkBytes: 65_536, maxChunks: L.streamChunks };
    const cancellation = signal ?? new AbortController().signal; let reads = 0;
    const charge = () => { if (++reads > L.packageChunks) fail('backup-stream-budget'); };
    for (const entry of description.blobs) {
      checkAbort(signal); const file = await store.openReadOnly(refs.get(entry.sha256)!, { ...streamLimits, maxChunkBytes: L.chunkBytes }); checkAbort(signal);
      if (file.size !== entry.byteLength) fail('backup-body-size');
      let verified = false;
      const reader = checkedBlobStream(workspaceInputChunks(file.stream(), cancellation, charge), streamLimits, () => { verified = true; },
        { digest: entry.sha256, byteLength: entry.byteLength }, signal).getReader();
      try { for (;;) { checkAbort(signal); charge(); const r = await reader.read(); checkAbort(signal); if (r.done) break; }
        if (!verified) fail('backup-body-incomplete');
      } catch (error) { try { await reader.cancel(error); } catch { /* Original failure wins. */ } throw error; }
      finally { reader.releaseLock(); }
    }
    checkAbort(signal); return new BackupSourceCapture(bytes, table, evidence, source, publication, description);
  }
}
