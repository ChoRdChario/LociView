import { inspectProjectCandidates, type CandidateIssue, type ProjectCandidatesInspection } from './projectCandidates';
import type { HistoryReadLimits } from './atomicHistory';
import { canonical, list, object, same, string } from './projectGraphSupport';
import { checkContentFacts, sourceIndexInRange, type ContentCheck, type ContentFact, type ContentRequest, type EvidenceScope, type ProjectContentVerifier } from './projectContentChecks';
import { cloneCanonicalValue, DomainValidationError, reject, type JsonObject, type JsonValue, type ValidationIssue } from './values';

type Candidates = Extract<ProjectCandidatesInspection, { kind: 'project-candidate-inspection' }>;
export type ProjectContentInspection = Readonly<{ kind: 'rejected'; issue: ValidationIssue }> | Readonly<{
  kind: 'project-content-inspection'; token: string; scope: EvidenceScope; candidates: Candidates;
  checks: readonly ContentCheck[]; issues: readonly CandidateIssue[]; workUsed: number;
  pendingAuthority: readonly ['affected-closure-projection-and-same-token-provider'];
}>;
const repMap = 'representationsById', mediaMap = 'mediaResourcesById', revisionMap = 'assetRevisionsById';

/** Runs the candidate admission itself. A caller-supplied typed inspection is not authority. */
export async function inspectProjectContent(input: unknown, limits: HistoryReadLimits, verifier: ProjectContentVerifier,
  options: { verifyRetainedMedia?: boolean | ((record: JsonObject) => Promise<boolean>) } = {}): Promise<ProjectContentInspection> {
  const candidates = await inspectProjectCandidates(input, limits); if (candidates.kind === 'rejected') return candidates;
  try {
    const scope = verifier.scope;
    if (scope !== 'development-fixture' && scope !== 'development-validation' && scope !== 'ratified-profile') reject('value', ['evidenceScope']);
    let work = candidates.workUsed;
    const charge = (amount = 1) => { work += amount; if (work > limits.maxWork) reject('limit', ['contentWork']); };
    const checked = (map: string) => candidates.fields.filter(f => f.path.length === 2 && f.path[0] === map).flatMap(f => {
      const valid = new Set(f.validOperationIds);
      return f.candidates.filter(c => valid.has(c.operationId) && c.value.kind === 'value').map(c => object(c.value.kind === 'value' ? c.value.value : undefined));
    });
    const unique = (records: readonly JsonObject[]) => [...new Map(records.map(r => [canonical(r), r])).entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, r]) => r);
    const reps = unique(checked(repMap)), media = unique(checked(mediaMap));
    // Only the known active strong closure requests bytes. Weak provenance never
    // causes a historical model read or becomes a package/GC root through inspection.
    const outgoing = new Map<string, string[]>();
    for (const edge of candidates.knownReferences) if (edge.strength === 'strong') {
      charge(); const targets = outgoing.get(edge.from) ?? []; targets.push(edge.to); outgoing.set(edge.from, targets);
    }
    const required = new Set(candidates.knownActiveRoots), queue = [...required];
    for (let i = 0; i < queue.length; i++) for (const to of outgoing.get(queue[i]!) ?? []) {
      charge(); if (!required.has(to)) { required.add(to); queue.push(to); }
    }
    const inspect = async (reader: Pick<ProjectContentVerifier, 'scope' | 'verify'>, live = () => {}, readonlyMediaBatch = false) => {
    const checks: ContentCheck[] = [], added: CandidateIssue[] = [];
    const report = (path: readonly string[], code: string, kind: CandidateIssue['kind'] = 'unverified', operationId?: string) => {
      added.push(Object.freeze({ path: Object.freeze([...path]), code, kind, ...(operationId ? { operationId } : {}) }));
    };
    const prepareRequest = (fact: ContentFact, records: readonly JsonObject[], context: JsonObject): ContentRequest => {
      const request = Object.freeze({ token: candidates.token, fact, records: Object.freeze([...records]), context: cloneCanonicalValue(context, limits) as JsonObject });
      charge(canonical(request as unknown as JsonValue).length);
      return request;
    };
    const finishQuery = (request: ContentRequest, path: readonly string[], attempt: { ok: true; raw: unknown } | { ok: false; error: unknown }): ContentCheck => {
      let result: ContentCheck = { request, path, outcome: 'failed' };
      try {
        if (!attempt.ok) throw attempt.error;
        const response = object(cloneCanonicalValue(attempt.raw, limits));
        charge(canonical(response).length);
        if (!response || typeof response !== 'object' || Array.isArray(response)) reject('type', ['response']);
        if (Object.keys(response).sort().join(',') !== (response.outcome === 'verified' ? 'facts,outcome,request,scope' : 'outcome,request,scope')) reject('key', ['response']);
        if (!same(response.request, request as unknown as JsonValue) || response.scope !== scope) result = { request, path, outcome: 'stale' };
        else if (response.outcome === 'verified') {
          const facts = object(response.facts); if (!facts || typeof facts !== 'object' || Array.isArray(facts)) reject('type', ['facts']);
          checkContentFacts(request, facts); result = { request, path, outcome: 'verified', facts };
        } else if (['missing', 'unsupported', 'failed'].includes(string(response.outcome))) result = { request, path, outcome: response.outcome as ContentCheck['outcome'] };
        else reject('value', ['outcome']);
      } catch (error) {
        if (error instanceof DomainValidationError && (error.issue.path[0] === 'contentWork' || error.issue.path[0] === 'contentInvocation')) throw error;
        result = { request, path, outcome: error instanceof DomainValidationError ? 'malformed' : 'failed' };
      }
      live(); const frozen = Object.freeze({ ...result, path: Object.freeze([...path]) }); checks.push(frozen);
      if (result.outcome !== 'verified') report(path, `${request.fact}-${result.outcome}`);
      return frozen;
    };
    const query = async (fact: ContentFact, records: readonly JsonObject[], context: JsonObject, path: readonly string[]): Promise<ContentCheck> => {
      const request = prepareRequest(fact, records, context);
      let attempt: { ok: true; raw: unknown } | { ok: false; error: unknown };
      try {
        live(); const raw = await reader.verify(request); live();
        attempt = { ok: true, raw };
      } catch (error) {
        if (error instanceof DomainValidationError && (error.issue.path[0] === 'contentWork' || error.issue.path[0] === 'contentInvocation')) throw error;
        attempt = { ok: false, error };
      }
      return finishQuery(request, path, attempt);
    };
    const repEvidence = new Map<string, ContentCheck>();
    for (const r of reps.filter(r => required.has(string(r.id)))) {
      charge(); const result = await query('representation', [r], {}, [repMap, string(r.id), 'formatProfile']);
      repEvidence.set(canonical(r), result);
    }
    const checkedMedia = new Set<string>();
    if (readonlyMediaBatch && media.length > 1) {
      const batch: { request: ContentRequest; path: readonly string[] }[] = [];
      for (const r of media) {
        charge();
        checkedMedia.add(string(r.id));
        batch.push({ request: prepareRequest('media', [r], {}), path: [mediaMap, string(r.id), 'blob'] });
      }
      let next = 0, hasFatal = false, fatal: unknown;
      const outcomes = new Array<{ ok: true; raw: unknown } | { ok: false; error: unknown }>(batch.length);
      await Promise.all(Array.from({ length: Math.min(4, batch.length) }, async () => {
        while (!hasFatal) {
          const index = next++;
          if (index >= batch.length) return;
          try {
            live();
            const raw = await reader.verify(batch[index]!.request);
            live();
            outcomes[index] = { ok: true, raw };
          } catch (error) {
            if (error instanceof DomainValidationError && (error.issue.path[0] === 'contentWork' || error.issue.path[0] === 'contentInvocation')) {
              if (!hasFatal) { hasFatal = true; fatal = error; }
              return;
            }
            outcomes[index] = { ok: false, error };
          }
        }
      }));
      if (hasFatal) throw fatal;
      for (let i = 0; i < batch.length; i++) finishQuery(batch[i]!.request, batch[i]!.path, outcomes[i]!);
    } else {
      for (const r of media) {
        charge();
        if (!required.has(string(r.id)) && !(typeof options.verifyRetainedMedia === 'function' ?
          await options.verifyRetainedMedia(r) : options.verifyRetainedMedia)) continue;
        checkedMedia.add(string(r.id)); await query('media', [r], {}, [mediaMap, string(r.id), 'blob']);
      }
    }
    const families = new Map<string, JsonObject[]>();
    for (const r of reps.filter(r => required.has(string(r.id)))) { const key = canonical([r.assetId!, r.variantFamilyId!]), family = families.get(key) ?? []; family.push(r); families.set(key, family); }
    for (const records of families.values()) {
      const context = { assetId: records[0]!.assetId!, variantFamilyId: records[0]!.variantFamilyId! };
      const result = await query('family-envelope', records, context, [repMap, string(records[0]!.id), 'logicalBoundsAsset']);
      // One family result constrains every encoding; a failure is not just the first member's failure.
      if (result.outcome !== 'verified') for (const r of records.slice(1)) report([repMap, string(r.id), 'logicalBoundsAsset'], `family-envelope-${result.outcome}`);
      if (records.length > 1) {
        const contribution = await query('family-contribution', records, context, [repMap, string(records[0]!.id), 'variantFamilyId']);
        if (contribution.outcome !== 'verified') for (const r of records.slice(1)) report([repMap, string(r.id), 'variantFamilyId'], `family-contribution-${contribution.outcome}`);
      }
    }
    // Use only unambiguous complete revision/representation records for a class proof.
    // Immutable conflicts stay diagnosed; a successful sibling does not resolve them.
    const table = (map: string) => object(candidates.unambiguousRecords[map]) as Readonly<Record<string, JsonObject>>;
    const groups = new Map<string, { revision: JsonObject; entry: JsonObject }[]>();
    for (const r of Object.values(table(revisionMap))) for (const e of list(r.anchorCompatibilityClasses).map(object)) {
      charge(); const group = groups.get(string(e.id)) ?? []; group.push({ revision: r, entry: e }); groups.set(string(e.id), group);
    }
    const clearedClasses = new Set<string>();
    for (const [classId, entries] of groups) if (entries.length > 1) {
      const first = entries[0]!, selected: JsonObject[] = []; let complete = true;
      for (const e of entries) {
        if (e.revision.assetId !== first.revision.assetId || !same(e.entry.targetVariantFamilyIds, first.entry.targetVariantFamilyIds)) complete = false;
        selected.push(e.revision);
        for (const id of list(e.revision.representationIds)) {
          charge(); const r = table(repMap)[string(id)]; if (!r) { complete = false; continue; }
          if (list(e.entry.targetVariantFamilyIds).includes(r.variantFamilyId!)) {
            // A class proof may reuse application-owned, exact immutable content
            // evidence. Inactive history is not a request to fetch its weak bytes.
            selected.push(r);
          }
        }
        for (const family of list(e.entry.targetVariantFamilyIds)) if (!list(e.revision.representationIds).some(id => table(repMap)[string(id)]?.variantFamilyId === family)) complete = false;
      }
      if (!complete) continue;
      const result = await query('surface-equivalence', unique(selected), { classId, assetId: first.revision.assetId!, targetVariantFamilyIds: first.entry.targetVariantFamilyIds! },
        [revisionMap, string(first.revision.id), 'anchorCompatibilityClasses']);
      if (result.outcome === 'verified') for (const e of entries) clearedClasses.add(`${e.revision.id}:${classId}`);
      else for (const e of entries.slice(1)) report([revisionMap, string(e.revision.id), 'anchorCompatibilityClasses'], `surface-equivalence-${result.outcome}`);
    }
    const anchorsChecked = new Set<string>(), anchorsPending = new Set<string>();
    for (const f of candidates.fields) if ((f.path[0] === 'captionsById' || f.path[0] === 'sceneCaptionMembershipsById' && candidates.source.semanticProfile === 'map2') && f.path[2] === 'anchor') {
      const valid = new Set(f.validOperationIds);
      for (const c of f.candidates) if (valid.has(c.operationId) && c.value.kind === 'value') {
        charge(); const anchor = object(c.value.value), evidence = anchor.hitEvidence ? object(anchor.hitEvidence) : undefined;
        const source = evidence?.source ? object(evidence.source) : undefined; if (!source?.surfaceRef) continue;
        const r = table(repMap)[string(source.representationId)], facts = r && repEvidence.get(canonical(r));
        if (facts?.outcome !== 'verified') { anchorsPending.add(f.path[1]!); report(f.path, 'source-index-unverified', 'unverified', c.operationId); continue; }
        anchorsChecked.add(f.path[1]!);
        if (!sourceIndexInRange(object(source.surfaceRef), facts.facts!)) report(f.path, 'source-index-out-of-range', 'invalid', c.operationId);
      }
    }
    const issues = candidates.issues.filter(i => {
      if (i.kind !== 'unverified') return true;
      if (i.code === 'verified-media-bytes-required') return !checkedMedia.has(i.path[1]!);
      if (i.code === 'verified-profile-content-bounds-catalog-required') return !required.has(i.path[1]!);
      if (i.code === 'verified-source-index-range-required') return !anchorsChecked.has(i.path[1]!) || anchorsPending.has(i.path[1]!);
      if (i.code === 'verified-surface-equivalence-required') {
        const r = table(revisionMap)[i.path[1]!];
        return !r || list(r.anchorCompatibilityClasses).some(e => { const id = string(object(e).id); return (groups.get(id)?.length ?? 0) > 1 && !clearedClasses.has(`${r.id}:${id}`); });
      }
      return true;
    });
    live(); return Object.freeze({ kind: 'project-content-inspection' as const, token: candidates.token, scope, candidates, checks: Object.freeze(checks), workUsed: work,
      issues: Object.freeze([...new Map([...issues, ...added].map(i => [canonical(i as unknown as JsonValue), i])).values()]),
      pendingAuthority: Object.freeze(['affected-closure-projection-and-same-token-provider'] as const) });
    };
    if (media.some(r => !required.has(string(r.id)))) return await inspect(verifier);
    const withReadonlyContent = verifier.withReadonlyContent;
    if (!withReadonlyContent) return await inspect(verifier);
    let open = true, invoked = false, completed = false, invalid = false;
    let result: Awaited<ReturnType<typeof inspect>> | undefined;
    const live = () => { if (!open || invalid) reject('value', ['contentInvocation']); };
    try {
      await withReadonlyContent.call(verifier, reader => {
        const pending = (async () => {
        if (!open || invoked) { invalid = true; reject('value', ['contentInvocation']); }
        invoked = true;
        try {
          if (reader.scope !== scope) reject('value', ['contentInvocation']);
          const owned = await inspect(reader, live, true); live(); result = owned; completed = true;
        } catch (error) { invalid = true; throw error; }
        })();
        // A faulty port may ignore the promise; its late failure is still observed.
        void pending.catch(() => {}); return pending;
      });
      live(); if (!invoked || !completed || !result) reject('value', ['contentInvocation']);
      return result!;
    } finally { open = false; }
  } catch (error) { if (error instanceof DomainValidationError) return Object.freeze({ kind: 'rejected', issue: error.issue }); throw error; }
}
