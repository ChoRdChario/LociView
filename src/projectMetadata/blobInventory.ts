import type { ContentRequest } from '../domain/projectContentChecks';
import { cloneCanonicalValue, type JsonObject } from '../domain/values';
import type { VerifiedInventoryPort } from './contentEvidence';
import { checkLimits, type MetadataLimits } from './format';
import type { PresentBodyObserver, OriginBlobStore } from './blobStore';
import { recordBlobRefs } from '../domain/portableMedia';
import { assertTextPreparation, json, type MetadataReadPorts } from './persistence';

type VerifiedFile = Awaited<ReturnType<OriginBlobStore['open']>>;

/** Known self-contained Representation/Media body closure only; no decoder/profile authority. */
export function blobInventory(store: OriginBlobStore, inputLimits: MetadataLimits, preparation?: MetadataReadPorts,
  presentBody?: PresentBodyObserver,
  mediaFiles?: WeakMap<ContentRequest, VerifiedFile | undefined>, backupReader?: MetadataReadPorts['fs']): VerifiedInventoryPort {
  const limits = checkLimits(inputLimits);
  // Only within a single live inspection. Distinct facts still need their own receipts.
  const present = (preparation || backupReader) && new Set<string>();
  return { async inspect(input: ContentRequest) {
    if (preparation) assertTextPreparation(preparation);
    const request = cloneCanonicalValue(input, limits) as unknown as ContentRequest;
    if (!request.records?.length) return 'unverified';
    let found = false;
    for (const r of request.records) {
      if (request.fact === 'surface-equivalence' && typeof r.id === 'string' && r.id.startsWith('rev_') && !Object.hasOwn(r, 'blob')) continue;
      if (!r.blob || typeof r.blob !== 'object' || Array.isArray(r.blob)) return 'unverified';
      found = true;
      for (const ref of recordBlobRefs(r)) {
        const key = present ? json(ref) : '';
        if (present?.has(key)) continue;
        if (typeof presentBody === 'object' && !preparation) {
          if ('hasVerified' in presentBody) {
            if (presentBody.hasVerified(store, ref)) continue;
          } else if (presentBody.store === store) {
            await presentBody.verify(ref);
            continue;
          }
        }
        // Only the exact single-media request can consume the captured stream.
        // Both inventory checks still observe the store independently.
        const state = mediaFiles && !mediaFiles.has(input) && request.fact === 'media' && request.records.length === 1 && r.portableDisplay === undefined
          ? await store.inspect(ref, undefined, true, file => mediaFiles.set(input, file))
          : await store.inspect(ref, preparation);
        if (preparation) assertTextPreparation(preparation);
        if (state !== 'verified-present') return state;
        present?.add(key);
        if (typeof presentBody === 'function') presentBody(store, ref);
      }
    }
    return found ? 'verified-present' : 'unverified';
  } };
}
