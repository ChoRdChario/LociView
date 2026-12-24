import {projectSceneApplicationImports} from './helpers/projectSceneApplicationImports';
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { planSceneCommand, previewScenePlan, type SceneCommand } from '../src/scene/commands';
import { chooseStartupScene, resolveScene } from '../src/scene/resolve';
import { value, type Field, type Lifecycle, type Membership, type Scene,
  type SceneResources, type SceneState } from '../src/scene/types';

const id = (prefix: string, n: number) => `${prefix}_${n.toString(16).padStart(32, '0')}`;
const sca = id('scn', 1), scb = id('scn', 2), ast = id('ast', 1), cap = id('cap', 1);
const samA = id('sam', 1), samB = id('sam', 2), scmA = id('scm', 1), scmB = id('scm', 2);
const frame = id('frm', 1), assetFrame = id('frm', 2), viewA = id('view', 1), viewB = id('view', 2);
const unresolved = <T>(): Field<T> => ({ kind: 'unresolved', reason: 'conflict' });
const lifecycle = (deleted = false): Field<Lifecycle> => deleted
  ? value({ state: 'deleted', eventId: id('evt', 1), reason: 'userDelete' })
  : value({ state: 'active', eventId: id('evt', 1), reason: 'initial' });
const scene = (key: string, name: string, viewId: string | null = null): Scene => ({ id: key,
  name: value(name), orderKey: value('A'), defaultViewId: value(viewId), lifecycle: lifecycle() });
const edge = (key: string, sceneId: string, resourceId: string, orderKey = 'A'): Membership =>
  ({ id: key, sceneId, resourceId, orderKey: value(orderKey), lifecycle: lifecycle() });
function fixture(): { state: SceneState; resources: SceneResources } {
  const state: SceneState = { token: 'head-1', defaultSceneId: value(sca),
    scenes: { [sca]: scene(sca, 'A', viewA), [scb]: scene(scb, 'B', viewB) },
    assetMemberships: { [samA]: edge(samA, sca, ast), [samB]: edge(samB, scb, ast) },
    captionMemberships: { [scmA]: edge(scmA, sca, cap), [scmB]: edge(scmB, scb, cap) } };
  const resources: SceneResources = { token: state.token, projectFrameId: frame,
    assets: { [ast]: { id: ast, lifecycle: lifecycle(), projection: value({ assetFrameId: assetFrame,
      bindingId: id('bnd', 1), revisionId: id('rev', 1), representationIds: [id('rep', 1)], anchorCompatibilityIds: ['surface-1'] }) } },
    captions: { [cap]: { id: cap, lifecycle: lifecycle(), title: value('Shared'), body: value('One resource'),
      anchor: value({ kind: 'asset', assetId: ast, assetFrameId: assetFrame, positionAsset: [1, 2, 3],
        authoredAnchorCompatibilityId: 'surface-1', authoredAssetRevisionId: id('rev', 1) }) } },
    views: { [viewA]: { id: viewA, sceneId: sca, projectFrameId: frame, lifecycle: lifecycle(),
      camera: value({ preset: 'A' }), background: value({ color: 'A' }) },
    [viewB]: { id: viewB, sceneId: scb, projectFrameId: frame, lifecycle: lifecycle(),
      camera: value({ preset: 'B' }), background: value({ color: 'B' }) } },
    materials: {} };
  return { state, resources };
}
function composition(state: SceneState, resources: SceneResources, sceneId = sca) {
  const result = resolveScene(state, resources, sceneId);
  expect(result.kind).toBe('ready'); if (result.kind !== 'ready') throw new Error('blocked');
  return result.composition;
}
function run(state: SceneState, resources: SceneResources, command: SceneCommand) {
  return previewScenePlan(state, planSceneCommand(state, resources, command, id('evt', 100)), `${state.token}-preview`);
}

describe('disconnected Scene domain (pure portions of SCN-DOM-01–09, not device/storage acceptance)', () => {
  it('SCN-DOM-01: derives A/B/A without mutating history, copying Caption content or leaking entry views', () => {
    const { state, resources } = fixture(); const before = structuredClone({ state, resources });
    const a = composition(state, resources); const b = composition(state, resources, scb);
    expect(a.entryView?.viewId).toBe(viewA); expect(b.entryView?.viewId).toBe(viewB);
    expect(composition(state, resources)).toEqual(a);
    expect(a.captions[0]?.captionId).toBe(b.captions[0]?.captionId);
    expect({ state, resources }).toEqual(before);
    expect(chooseStartupScene(state, scb)).toEqual({ sceneId: scb, issues: [] });
    const badDefault = { ...state, defaultSceneId: unresolved<string>() };
    expect(chooseStartupScene(badDefault).sceneId).toBeUndefined();
    expect(chooseStartupScene(badDefault, scb).sceneId).toBe(scb);
    expect(chooseStartupScene({ ...state, defaultSceneId: value(id('scn', 99)) }).sceneId).toBeUndefined();
    expect(resolveScene(state, resources, id('scn', 99)).kind).toBe('blocked');
  });

  it('SCN-DOM-02/03/07: excludes only membership; hidden-owner Caption stays listed and ProjectAnchor stays visible', () => {
    const { state, resources } = fixture();
    const next = run(state, resources, { kind: 'exclude', resourceKind: 'asset', membershipId: samA });
    const cap2 = id('cap', 2), scm2 = id('scm', 3);
    const withProject = { ...next, captionMemberships: { ...next.captionMemberships, [scm2]: edge(scm2, sca, cap2) } };
    const current = { ...resources, token: next.token, captions: { ...resources.captions,
      [cap2]: { ...resources.captions[cap]!, id: cap2,
        anchor: value({ kind: 'project' as const, projectFrameId: frame, positionProject: [0, 1, 2] as const }) } } };
    const a = composition(withProject, current); const b = composition(withProject, current, scb);
    expect(a.assets).toEqual([]); expect(a.captions.map(c => c.marker)).toEqual(['suppressed', 'visible']);
    expect(b.assets).toHaveLength(1); expect(resources.assets[ast]).toBeDefined();
    const result = resolveScene(withProject, current, sca);
    expect(result.issues).toContainEqual({ code: 'hidden-owner', entityId: cap, field: 'anchor', action: 'show-model' });
    const detached = run(state, resources, { kind: 'exclude', resourceKind: 'caption', membershipId: scmA });
    expect(composition(detached, { ...resources, token: detached.token }).captions).toEqual([]);
    expect(composition(detached, { ...resources, token: detached.token }, scb).captions).toHaveLength(1);
    expect(Object.keys(resources.captions)).toEqual([cap]);
  });

  it('SCN-DOM-03/04: new resource snapshot changes shared content/binding in both Scenes without remapping anchors', () => {
    const { state, resources } = fixture(); const before = structuredClone(state);
    const updated: SceneResources = { ...resources,
      assets: { [ast]: { ...resources.assets[ast]!, projection: value({ assetFrameId: assetFrame,
        bindingId: id('bnd', 2), revisionId: id('rev', 2), representationIds: [id('rep', 2)], anchorCompatibilityIds: ['surface-2'] }) } },
      captions: { [cap]: { ...resources.captions[cap]!, body: value('Participant edit') } } };
    for (const scn of [sca, scb]) {
      const result = composition(state, updated, scn);
      expect(result.assets[0]?.projection.bindingId).toBe(id('bnd', 2));
      expect(result.captions[0]?.body).toEqual(value('Participant edit'));
      expect(result.captions[0]?.marker).toBe('needsReview');
      expect(result.captions[0]?.anchor).toEqual(resources.captions[cap]!.anchor);
    }
    expect(state).toEqual(before);
  });

  it('SCN-DOM-05: duplicate/lifecycle/order conflicts never project a membership winner', () => {
    const { state, resources } = fixture(); const duplicateId = id('sam', 3);
    for (const entries of [
      { ...state.assetMemberships, [duplicateId]: edge(duplicateId, sca, ast) },
      { [duplicateId]: edge(duplicateId, sca, ast), ...state.assetMemberships },
      { ...state.assetMemberships, [duplicateId]: { ...edge(duplicateId, sca, ast), lifecycle: unresolved<Lifecycle>() } },
    ]) {
      const result = resolveScene({ ...state, assetMemberships: entries }, resources, sca);
      expect(result.kind).toBe('ready');
      if (result.kind === 'ready') expect(result.composition.assets).toEqual([]);
      expect(result.issues.some(i => i.code === 'duplicate')).toBe(true);
    }
    for (const override of [{ lifecycle: unresolved<Lifecycle>() }, { orderKey: unresolved<string>() }]) {
      const changed = { ...state, assetMemberships: { ...state.assetMemberships, [samA]: { ...state.assetMemberships[samA]!, ...override } } };
      expect(composition(changed, resources).assets).toEqual([]);
    }
    const blocked = { ...state, scenes: { ...state.scenes, [sca]: { ...state.scenes[sca]!, lifecycle: unresolved<Lifecycle>() } } };
    expect(resolveScene(blocked, resources, sca).kind).toBe('blocked');
    expect(composition(blocked, resources, scb).assets).toHaveLength(1);
  });

  it('SCN-DOM-05: unresolved binding, anchor, text and entry view affect only their own projection', () => {
    const { state, resources } = fixture();
    const badBinding = { ...resources, assets: { [ast]: { ...resources.assets[ast]!, projection: unresolved<import('../src/scene/types').AssetProjection>() } } };
    const a = composition(state, badBinding);
    expect(a.assets).toEqual([]); expect(a.captions[0]?.marker).toBe('suppressed');
    const badAnchor = { ...resources, captions: { [cap]: { ...resources.captions[cap]!, anchor: unresolved<import('../src/scene/types').Anchor>(), title: unresolved<string>() } } };
    const b = composition(state, badAnchor);
    expect(b.assets).toHaveLength(1); expect(b.captions[0]?.marker).toBe('suppressed');
    expect(b.captions[0]?.title.kind).toBe('unresolved'); expect(b.captions[0]?.body).toEqual(value('One resource'));
    expect(composition({ ...state, scenes: { ...state.scenes, [sca]: { ...state.scenes[sca]!, defaultViewId: value(viewB) } } }, resources).entryView).toBeUndefined();
    expect(composition(state, { ...resources, views: {} }).entryView).toBeUndefined();
    const viewConflict = { ...state, scenes: { ...state.scenes, [sca]: { ...state.scenes[sca]!, defaultViewId: unresolved<string | null>() } } };
    expect(composition(viewConflict, resources).assets).toHaveLength(1);
    expect(composition(viewConflict, resources).entryView).toBeUndefined();
  });

  it('uses exact whole-record Scene/Project material precedence and excludes duplicates at their scope', () => {
    const { state, resources } = fixture(); const projectId = id('ovr', 1), sceneId = id('ovr', 2);
    const target = { assetId: ast, variantFamilyId: id('fam', 1), materialLayoutId: id('lay', 1), logicalMaterialSlotId: id('slot', 1) };
    const project = { id: projectId, lifecycle: lifecycle(), routing: value({ scope: { kind: 'project' as const }, target }), intent: value({ color: 'project', opacity: 0.5 }) };
    const local = { id: sceneId, lifecycle: lifecycle(), routing: value({ scope: { kind: 'scene' as const, sceneId: sca }, target }), intent: value({ color: 'scene' }) };
    const r = { ...resources, materials: { [projectId]: project, [sceneId]: local } };
    expect(composition(state, r).materials[0]?.intent).toEqual({ color: 'scene' });
    expect(composition(state, r, scb).materials[0]?.intent).toEqual({ color: 'project', opacity: 0.5 });
    const dup = id('ovr', 3);
    const result = resolveScene(state, { ...r, materials: { ...r.materials, [dup]: { ...local, id: dup } } }, sca);
    expect(result.kind).toBe('ready');
    if (result.kind === 'ready') expect(result.composition.materials[0]?.overrideId).toBe(projectId);
    expect(result.issues.filter(i => i.code === 'duplicate')).toHaveLength(2);
  });

  it('SCN-DOM-06: copies only resolved model memberships, with fresh IDs and stable order', () => {
    const { state, resources } = fixture(); const scn = id('scn', 3), sam = id('sam', 3);
    const next = run(state, resources, { kind: 'create', sceneId: scn, sourceSceneId: sca, activeSceneId: sca,
      name: '同じモデル・新しいシーン', orderKey: 'B', membershipIds: [sam] });
    expect(next.defaultSceneId).toEqual(state.defaultSceneId);
    expect(next.scenes[scn]?.defaultViewId).toEqual(value(null));
    expect(next.assetMemberships[sam]?.resourceId).toBe(ast);
    expect(next.captionMemberships).toEqual(state.captionMemberships);
    const result = composition(next, { ...resources, token: next.token }, scn);
    expect(result.assets).toHaveLength(1); expect(result.captions).toEqual([]); expect(result.entryView).toBeUndefined();
    expect(() => run(state, resources, { kind: 'create', sceneId: scn, sourceSceneId: sca, activeSceneId: scb,
      name: 'C', orderKey: 'B', membershipIds: [sam] })).toThrow('sourceSceneId');
    expect(() => run(state, resources, { kind: 'create', sceneId: scn, sourceSceneId: sca, activeSceneId: sca,
      name: 'C', orderKey: 'B', membershipIds: [] })).toThrow('membershipIds');
  });

  it('SCN-DOM-09: creates one default Scene and every explicit initial edge in one immutable plan', () => {
    const { state, resources } = fixture();
    const empty: SceneState = { ...state, scenes: {}, assetMemberships: {}, captionMemberships: {}, defaultSceneId: { kind: 'unresolved', reason: 'missing' } };
    const before = structuredClone(empty);
    const plan = planSceneCommand(empty, resources, { kind: 'initialize', sceneId: sca, name: 'シーン 1', orderKey: 'A',
      assets: [{ assetId: ast, membershipId: samA, orderKey: 'A' }] }, id('evt', 10));
    expect(Object.keys(plan.next.scenes)).toEqual([sca]); expect(plan.next.defaultSceneId).toEqual(value(sca));
    expect(Object.keys(plan.next.assetMemberships)).toEqual([samA]); expect(plan.next.captionMemberships).toEqual({});
    expect(empty).toEqual(before); expect(Object.isFrozen(plan.next.scenes[sca])).toBe(true);
    expect(() => previewScenePlan({ ...empty, token: 'new-head' }, plan, 'preview')).toThrow('stale');
    expect(() => previewScenePlan(empty, plan, empty.token)).toThrow('previewToken');
  });

  it('SCN-DOM-06: preserves tied source order even when fresh membership IDs sort in reverse', () => {
    const { state, resources } = fixture();
    const ast2 = id('ast', 2), source2 = id('sam', 3), scn = id('scn', 3);
    const input = { ...state, assetMemberships: { ...state.assetMemberships, [source2]: edge(source2, sca, ast) } };
    input.assetMemberships[source2] = edge(source2, sca, ast2);
    const r = { ...resources, assets: { ...resources.assets, [ast2]: { ...resources.assets[ast]!, id: ast2 } } };
    const sourceOrder = composition(input, r).assets.map(a => a.assetId);
    const next = run(input, r, { kind: 'create', sceneId: scn, sourceSceneId: sca, activeSceneId: sca,
      name: 'Ordered', orderKey: 'B', membershipIds: [id('sam', 5), id('sam', 4)] });
    expect(composition(next, { ...r, token: next.token }, scn).assets.map(a => a.assetId)).toEqual(sourceOrder);
    expect(next.assetMemberships[samA]).toEqual(input.assetMemberships[samA]);
    expect(next.assetMemberships[source2]).toEqual(input.assetMemberships[source2]);
  });

  it('SCN-DOM-08: deleting Scenes never cascades resources; default and dependent edges block', () => {
    const { state, resources } = fixture();
    expect(() => run(state, resources, { kind: 'delete', sceneId: sca })).toThrow('defaultSceneId');
    expect(() => run(state, resources, { kind: 'delete', sceneId: scb })).toThrow('dependencies');
    const emptyB: SceneState = { ...state, assetMemberships: { [samA]: state.assetMemberships[samA]! }, captionMemberships: { [scmA]: state.captionMemberships[scmA]! } };
    const r = { ...resources, views: { [viewA]: resources.views[viewA]! } };
    const next = run(emptyB, r, { kind: 'delete', sceneId: scb });
    expect(next.scenes[scb]?.lifecycle).toEqual(value({ state: 'deleted', eventId: id('evt', 100), reason: 'userDelete' }));
    expect(resources.assets[ast]).toBeDefined(); expect(resources.captions[cap]).toBeDefined();
    const unseen = { ...next, captionMemberships: { ...next.captionMemberships, [scmB]: edge(scmB, scb, cap) } };
    expect(resolveScene(unseen, { ...r, token: next.token }, scb).kind).toBe('blocked');
    expect(unseen.captionMemberships[scmB]?.lifecycle).toEqual(lifecycle());
  });

  it('validates exact endpoint, fresh ID, scalar limits, view ownership and unresolved fields', () => {
    const { state, resources } = fixture();
    expect(() => run(state, resources, { kind: 'rename', sceneId: sca, name: ' ' })).toThrow('name');
    expect(() => run(state, resources, { kind: 'rename', sceneId: sca, name: 'あ'.repeat(257) })).toThrow('name');
    expect(() => run(state, resources, { kind: 'rename', sceneId: sca, name: '\ud800' })).toThrow('name');
    for (const name of ['x\u0085y', 'x\u2028y', 'x\u2029y'])
      expect(() => run(state, resources, { kind: 'rename', sceneId: sca, name })).toThrow('name');
    expect(run(state, resources, { kind: 'rename', sceneId: sca, name: 'e\u0301' }).scenes[sca]?.name).toEqual(value('é'));
    expect(() => run(state, resources, { kind: 'rename', sceneId: '__proto__', name: 'x' })).toThrow('id');
    expect(() => run(state, resources, { kind: 'setView', sceneId: sca, viewId: viewB })).toThrow('invalid');
    const cleared = run(state, resources, { kind: 'setView', sceneId: sca, viewId: null });
    expect(cleared.scenes[sca]?.defaultViewId).toEqual(value(null));
    expect(run(state, resources, { kind: 'setDefault', sceneId: scb }).defaultSceneId).toEqual(value(scb));
    expect(() => run(state, resources, { kind: 'include', sceneId: sca, resourceKind: 'asset', resourceId: ast,
      membershipId: id('sam', 3), orderKey: 'A' })).toThrow('duplicate');
    expect(() => run(state, resources, { kind: 'include', sceneId: sca, resourceKind: 'asset', resourceId: id('ast', 99),
      membershipId: id('sam', 3), orderKey: 'A' })).toThrow('missing');
    const conflicted = { ...state, scenes: { ...state.scenes, [sca]: { ...state.scenes[sca]!, name: unresolved<string>() } } };
    expect(() => run(conflicted, resources, { kind: 'rename', sceneId: sca, name: 'winner' })).toThrow('conflict');
    expect(() => resolveScene(state, { ...resources, token: 'another' }, sca)).toThrow('token mismatch');
    expect(() => run(state, { ...resources, token: 'another' }, { kind: 'setDefault', sceneId: scb })).toThrow('token mismatch');
  });

  it('isolates ordinary entries; only approved hosts, disconnected metadata and pure package controls may use the new core', () => {
    const walk = (path: string): string[] => readdirSync(path, { withFileTypes: true }).flatMap(entry => {
      const name = join(path, entry.name); return entry.isDirectory() ? walk(name) : [name];
    });
    for (const path of walk('src').filter(p => /\.(ts|tsx|js)$/.test(p))) {
      const source = readFileSync(path, 'utf8');
      const normalizedPath=path.replaceAll('\\','/');
      const applicationImports=projectSceneApplicationImports[normalizedPath];
      if(normalizedPath.startsWith('src/projectScene/'))expect(applicationImports,path).toBeDefined();
      if(source.includes("from 'three-compat-180"))expect(['src/projectFiles/glb.ts','src/projectFiles/legacy180Occurrences.ts','src/viewer/compat180/modelRuntime.ts','src/viewer/compat180/addons.d.ts'],path).toContain(normalizedPath);
      if(/from ['"][^'"]*compat180\/modelRuntime['"]|from ['"]\.\/modelRuntime['"]/.test(source))expect(['src/viewer/compat180/proof.ts'],path).toContain(normalizedPath);
      if(/from ['"][^'"]*modelLoader['"]/.test(source))expect(['src/viewer/loaders.ts','src/viewer/compat180/proof.ts'],path).toContain(normalizedPath);
      if(source.includes('captureOwnedOccurrenceProof')&&!normalizedPath.endsWith('/legacy180Occurrences.ts'))expect(['src/projectFiles/glbOccurrences.ts'],path).toContain(normalizedPath);

      if (source.includes("from './pointAnchorProof'")) expect(['session.ts', 'source.ts']).toContain(path.split(/[\\/]/).at(-1));
      const reviewEditPackage = /[\\/]projectPackage[\\/](reviewEdit|reviewEditControls|reviewEditJob|reviewCopyInput|cleanInputDescriptor|sceneAppend)\.ts$/.test(path);
      const attemptCleanupPackage = /[\\/]projectPackage[\\/](jobDiscovery|outputSpace|outputCleanupRead|outputAttempts)\.ts$/.test(path);
      const packageControl = attemptCleanupPackage || reviewEditPackage || /[\\/]projectPackage[\\/](reviewSnapshot|reviewSelection|reviewSource|reviewArchive|reviewOutputJob|cleanRecords|cleanSource|cleanArchive|cleanOutputJob|cleanInputJob|contract|manifest|historySummary|closure|protectedInventory|workspaceSource|contributionSource|contributionArchive|contributionEvidence|contributionReceiveJob|contributionOutputJob|outputJobs|receiveJobs|zipChecks|zipArchive|workspaceArchive|receiveJob|workspaceBases|outputJob|backupEvidence|backupSource|backupArchive|backupOutputJob|backupRestoreJob|restoreControls|outputIntegrityRead)\.ts$/.test(path);
      const packageMetadata = attemptCleanupPackage || reviewEditPackage || /[\\/]projectPackage[\\/](contract|manifest|reviewSnapshot|reviewSelection|reviewSource|reviewArchive|reviewOutputJob|cleanRecords|cleanSource|cleanArchive|cleanOutputJob|cleanInputJob|historySummary|closure|protectedInventory|workspaceSource|workspaceArchive|contributionSource|contributionArchive|contributionEvidence|contributionReceiveJob|contributionOutputJob|outputJobs|receiveJobs|receiveJob|workspaceBases|outputJob|backupEvidence|backupSource|backupArchive|backupOutputJob|backupRestoreJob|restoreControls|outputIntegrityRead)\.ts$/.test(path);
      const packageJournal = /[\\/]projectFiles[\\/]initialProject\.ts$/.test(path) || /[\\/]projectMetadata[\\/](packageRemote|session|journal|closedLocal)\.ts$/.test(path) || /[\\/]projectFiles[\\/](receiveWorkspace|sendWorkspace)\.ts$/.test(path) ||
        /[\\/]harness[\\/]projectScene[\\/](reviewView|validationHost|validationWorkspace|validationCatalog|validationGeneration)\.ts$/.test(path);
      // 06 §11/§12.3 permit these exact disconnected primitives, not an app importer.
      if (!applicationImports && !packageControl && !packageJournal) expect(source, path).not.toMatch(/(?:from\s+|import\s*\()['"][^'"]*\/projectPackage\//);
      const metadataFoundation = /[\\/]projectMetadata[\\/](format|source)\.ts$/.test(path);
      const metadataService = /[\\/]projectMetadata[\\/](closedLocal|requiredCapabilities|editorAttribution|pointAnchorProof|persistence|generationScope|repository|journal|contentEvidence|blobStream|blobStore|blobInventory|session|commands|remote|packageRemote|membership|records|assetStatus|modelMembership|modelAddition|modelReplacement|gsProxy|captionCandidates|sceneAuthoring|viewResolution|materialResolution|captionDeletion|assetDeletion|startupScene|captionAuthoring|captionUndo|captionReactivation|sceneOrganization)\.ts$/.test(path);
      // 05 §13.2 permits this exact new synthetic host, never ordinary/old saved activation.
      const metadataHost = /[\\/]harness[\\/]projectScene[\\/]metadata(Fixture|Storage|Host|Intent|MembershipControls|Models|ModelFacts|AssetStatusControls|ConflictControls|MaterialControls|CaptionLifecycleControls|StartupControls)\.ts$/.test(path);
      const validationFiles = /[\\/]projectFiles[\\/](rasterDecoders|streamSource|lociMyuCatalog|materialNormalization|meshSource|meshSourceSupport|meshSourceBinding|meshDecode|meshStl|meshPly|meshObj|meshGltf|nativeSpatialConversion|nativeSpatial|bodyBudget|validation|png|jpeg|photo|portableHeic|media|mediaContainer|avcMedia|hevcMedia|heic|glb|glbMaterials|glbOccurrences|legacy180Occurrences|pointPly|gsPly|initialProject|content|creation|conversionContent|modelFacts|receiveWorkspace|sendWorkspace|nativeMapping|nativeConversion|frozenV1Source|frozenV1Mapping|frozenV1Conversion|lociMyuSource|lociMyuMapping|lociMyuConversion)\.ts$/.test(path);
      const validationDisplay = /[\\/]harness[\\/]projectScene[\\/](modelTypes|modelCandidatePreview|validationProjection|validationRender|validationMaterials|validationCoverage|validationPointCoverage)\.ts$/.test(path);
      const validationHost = /[\\/]harness[\\/]projectScene[\\/](reviewView|reviewWorkspace|savedHost|validationHost|validationModeHost|validationCatalog|validationGeneration|validationWorkspace|validationReceiveControls|validationOutputControls|validationBrowser|gsProxyWorkflow|browserMetadataStorage|browserUiState|productWorkspace|productSources|viewCandidateLabels)\.ts$/.test(path);
      const productComposition = /[\\/]ui[\\/]projectScene[\\/](projectWorkspacePorts|projectWorkspace|projectRead|projectPanel|projectModels|projectViews|projectMaterials|projectMedia|projectRecovery|projectOrganization)\.ts$/.test(path);
      if (!applicationImports && !metadataFoundation && !metadataService && !metadataHost && !validationFiles && !validationDisplay && !validationHost && !packageMetadata && !productComposition) expect(source, path).not.toMatch(/(?:from\s+|import\s*\()['"][^'"]*\/projectMetadata\//);
      if(applicationImports){
        const imports=[...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m=>m[2]!);
        expect(imports.every(p=>applicationImports.includes(p)),path).toBe(true);
        if(normalizedPath.startsWith('src/projectScene/')){
          expect(imports.every(p=>!/(harness|fixtures|poc)/.test(p)),path).toBe(true);
          expect(source,path).not.toMatch(/\b(createSyntheticProject|fixtureModelBytes|metadataIntent|SyntheticSession)\b/);
        }
      } else if (packageControl) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const byFile: Record<string, string[]> = {
          jobDiscovery: ['../projectMetadata/format'],
          outputSpace: ['../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', './contract'],
          reviewSnapshot: ['../projectMetadata/requiredCapabilities', '../domain/portableMedia', '../core/json', '../domain/projectGraph', '../domain/projectGraphSupport', '../domain/projectMutableFields', '../domain/projectProfile', '../domain/projectRecordFields', '../domain/projectRecords', '../domain/values', '../projectMetadata/blobStore', '../projectMetadata/source', './cleanRecords', './contract', './manifest'],
          reviewSelection: ['../domain/projectCandidates', '../domain/projectGraphSupport', '../domain/projectMutableFields', '../domain/projectRecords', '../domain/values', '../projectMetadata/source', '../projectMetadata/persistence', './cleanRecords', './contract', './manifest', './reviewSnapshot'],
          reviewSource: ['../domain/projectGraphSupport', '../domain/projectContentChecks', '../projectMetadata/blobStore', '../projectMetadata/session', '../projectMetadata/source', '../scene/projectProvider', './cleanSource', './contributionEvidence', './contract', './manifest', './reviewSelection', './reviewSnapshot', './zipChecks'],
          reviewArchive: ['../projectMetadata/requiredCapabilities', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/blobStore', '../projectMetadata/source', './contract', './manifest', './reviewSource', './reviewSnapshot', './zipArchive', './workspaceArchive', './zipChecks'],
          reviewOutputJob: ['./outputSpace', './jobDiscovery', './outputCleanupRead', '../projectMetadata/requiredCapabilities', '../platform/fs', '../projectMetadata/blobStore', '../domain/projectContentChecks', '../projectMetadata/format', '../projectMetadata/source', '../projectMetadata/persistence', './contract', './manifest', './reviewSource', './reviewSnapshot', './reviewSelection', './reviewArchive', './workspaceArchive', './contributionEvidence', './workspaceBases', './protectedInventory', './zipChecks'],
          cleanRecords: ['../domain/portableMedia', '../domain/projectCandidates', '../domain/projectGraph', '../domain/projectGraphSupport', '../domain/projectMutableFields', '../domain/projectProfile', '../domain/projectRecords', '../domain/values', '../projectMetadata/persistence', '../projectMetadata/source', './contract', './manifest'],
          cleanSource: ['../domain/projectContentChecks', '../domain/projectGraphSupport', '../domain/projectRecords', '../domain/values', '../projectMetadata/blobStore', '../projectMetadata/blobStream', '../projectMetadata/source', '../projectMetadata/session', '../scene/projectProvider', './contract', './contributionEvidence', './closure', './cleanRecords', './manifest', './zipChecks', '../domain/projectCandidates', './protectedInventory'],
          cleanArchive: ['../projectMetadata/requiredCapabilities', '../projectMetadata/blobStore', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/source', './contract', './cleanSource', './contributionEvidence', './manifest', './zipArchive', './workspaceArchive', './zipChecks'],
          cleanInputJob: ['./jobDiscovery', './zipArchive', '../platform/fs', '../projectMetadata/persistence', '../projectMetadata/format', '../projectMetadata/journal', './cleanArchive', './contract', './cleanInputDescriptor', './reviewEditControls', './workspaceBases', './outputIntegrityRead'],
          cleanInputDescriptor: ['../projectMetadata/format', '../projectMetadata/persistence', './cleanArchive', './manifest'],
          reviewEdit: ['../platform/fs', '../domain/projectGraphSupport', '../projectMetadata/format', '../projectMetadata/source', '../projectMetadata/persistence', './cleanArchive', './cleanInputDescriptor', './cleanRecords', './cleanSource', './contributionEvidence', './contract', './manifest', './reviewArchive', './reviewSnapshot', './zipArchive'],
          reviewCopyInput: ['../platform/fs', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/format', '../projectMetadata/source', '../projectMetadata/journal', '../projectMetadata/requiredCapabilities', '../projectMetadata/persistence', './contract', './cleanInputDescriptor', './cleanSource', './cleanRecords', './contributionEvidence', './reviewSnapshot', './reviewArchive', './manifest', './workspaceBases', './outputIntegrityRead'],
          reviewEditControls: ['../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/journal', './contract', './cleanInputDescriptor', './manifest', './reviewEdit', './cleanArchive', './workspaceBases', './outputIntegrityRead', './reviewCopyInput'],
          reviewEditJob: ['../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/session', './cleanInputDescriptor', './cleanInputJob', './reviewEdit', './reviewEditControls', './reviewCopyInput'],
          cleanOutputJob: ['./outputSpace', './jobDiscovery', './outputCleanupRead', '../projectMetadata/requiredCapabilities', '../platform/fs', '../projectMetadata/blobStore', '../domain/projectContentChecks', '../projectMetadata/format', '../projectMetadata/source', '../projectMetadata/persistence', './contract', './manifest', './cleanSource', './cleanRecords', './cleanArchive', './workspaceArchive', './contributionEvidence', './workspaceBases', './protectedInventory', './zipChecks'],
          restoreControls: ['../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/remote', './contract', './manifest'],
          backupRestoreJob: ['../platform/fs', '../domain/values', '../projectMetadata/blobStore', '../projectMetadata/blobStream', '../projectMetadata/format', '../projectMetadata/generationScope',
            '../projectMetadata/closedLocal', '../domain/portableMedia',
            '../projectMetadata/persistence', '../projectMetadata/session', '../projectMetadata/journal', './backupArchive', './contract', './workspaceBases',
            './receiveJobs', './outputJobs', './zipChecks', './restoreControls', '../projectMetadata/repository', '../projectMetadata/packageRemote', './manifest'],
          contract: ['../projectMetadata/requiredCapabilities', '../domain/projectProfile'], manifest: ['../projectMetadata/requiredCapabilities', '../core/json', '../domain/values', '../domain/projectGraphSupport',
            '../domain/projectRecordFields', '../domain/projectRecords', '../nativeGs/sha256', './contract'],
          backupEvidence: ['../projectMetadata/requiredCapabilities', '../domain/projectGraphSupport', '../domain/projectRecordFields', '../domain/values',
            '../projectMetadata/source', '../projectMetadata/blobStore', './workspaceBases', './contract', './manifest',
            './contributionEvidence', './historySummary', './closure', './protectedInventory', './zipChecks'],
          backupSource: ['../projectMetadata/session', '../projectMetadata/source', '../projectMetadata/blobStore', '../projectMetadata/blobStream',
            './workspaceBases', './contract', './manifest', './contributionEvidence', './backupEvidence', './workspaceArchive', './zipChecks'],
          backupArchive: ['../projectMetadata/requiredCapabilities', '../projectMetadata/blobStore', '../projectMetadata/source', '../domain/projectGraphSupport', '../domain/values',
            './contract', './manifest', './backupSource', './backupEvidence', './contributionEvidence', './workspaceArchive', './zipArchive', './zipChecks'],
          historySummary: ['../projectMetadata/source', '../domain/projectRecordFields', '../domain/projectRecords',
            '../domain/projectMutableFields', '../domain/projectProfile', '../domain/projectGraphSupport', '../domain/values', './contract', './manifest'],
          closure: ['../domain/portableMedia', '../domain/projectCandidates', '../domain/projectRecordFields', '../domain/projectGraphSupport', '../domain/values',
            '../projectMetadata/blobStore', './contract', './manifest'],
          protectedInventory: ['../domain/projectCandidates', '../domain/projectGraphSupport', '../domain/values', './contract', './manifest', './closure'],
          workspaceBases: ['./workspaceSource', '../projectMetadata/blobStore', '../projectMetadata/requiredCapabilities', '@automerge/automerge/slim', '../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/remote', '../projectMetadata/journal',
            '../projectMetadata/source', './contract', './manifest', './closure', './historySummary', './outputJob', './backupEvidence'],
          outputJob: ['./outputSpace', './jobDiscovery', './outputCleanupRead', '../projectMetadata/requiredCapabilities', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/source',
            './contract', './manifest', './workspaceSource', './workspaceArchive', './workspaceBases', './protectedInventory'],
          contributionOutputJob: ['./outputSpace', './jobDiscovery', './outputCleanupRead', '../projectMetadata/requiredCapabilities', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/source',
            './contract', './manifest', './contributionSource', './contributionEvidence', './contributionArchive', './workspaceBases', './protectedInventory'],
          backupOutputJob: ['./outputSpace', './jobDiscovery', './outputCleanupRead', '../projectMetadata/requiredCapabilities', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/source',
            './contract', './manifest', './backupArchive', './backupSource', './backupEvidence', './contributionEvidence', './workspaceArchive', '../domain/projectRecordFields', './workspaceBases', './zipChecks'],
          outputCleanupRead: ['../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence'],
          outputAttempts: ['../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/persistence', './outputCleanupRead', './outputJobs'],
          outputJobs: ['./jobDiscovery', '../platform/fs', '../projectMetadata/format', './outputJob', './contributionOutputJob', './backupOutputJob', './cleanOutputJob', './reviewOutputJob', './cleanSource', '../projectMetadata/blobStore',
            '../projectMetadata/persistence', './workspaceBases', './protectedInventory', './contract'],
          workspaceSource: ['../projectMetadata/requiredCapabilities', '../projectMetadata/session', '../projectMetadata/source', '../projectMetadata/blobStore', '../projectMetadata/blobStream',
            './contract', './manifest', './historySummary', './closure', './contributionEvidence'],
          // 06 §8.5/8.6: exact file/source/receive boundaries, not ordinary activation.
          contributionSource: ['../projectMetadata/requiredCapabilities', '@automerge/automerge/slim', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/blobStore',
            '../projectMetadata/blobStream', '../projectMetadata/session', '../projectMetadata/source', './contract', './manifest',
            './historySummary', './closure', './workspaceSource', './workspaceBases', './zipChecks', './zipArchive', './contributionEvidence'],
          contributionEvidence: ['../projectMetadata/requiredCapabilities', '@automerge/automerge/slim', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/source',
            './contract', './manifest', './historySummary', './closure'],
          contributionReceiveJob: ['./jobDiscovery', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/persistence',
            '../projectMetadata/remote', '../projectMetadata/journal', '../projectMetadata/packageRemote', './contract', './workspaceBases',
            './contributionSource', './contributionEvidence', './zipArchive', './closure'],
          receiveJobs: ['./jobDiscovery', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/journal',
            '../projectMetadata/packageRemote', './receiveJob', './contributionReceiveJob', './cleanInputJob', './outputIntegrityRead', './reviewCopyInput'],
          sceneAppend: ['@automerge/automerge/slim', '../domain/projectGraphSupport', '../domain/projectRecords', '../domain/projectRecordFields', '../domain/portableMedia',
            '../domain/values', '../platform/fs', '../projectMetadata/editorAttribution', '../projectMetadata/format', '../projectMetadata/persistence',
            '../projectMetadata/source', './cleanRecords', './cleanInputDescriptor', './contract', './reviewArchive', './reviewSnapshot'],
          contributionArchive: ['../projectMetadata/requiredCapabilities', '../projectMetadata/blobStore', '../domain/projectGraphSupport', '../domain/values', './contract', './manifest',
            './contributionSource', './workspaceArchive', './zipChecks'],
          outputIntegrityRead: ['../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', './contract', './zipArchive', './workspaceBases'],
          zipChecks: ['./manifest'], zipArchive: ['../core/taskYield', '../nativeGs/sha256', './contract', './manifest', './zipChecks'],
          workspaceArchive: ['../projectMetadata/requiredCapabilities', '@zip.js/zip.js', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/blobStore',
            '../projectMetadata/blobStream', '../projectMetadata/source', '../nativeGs/sha256', './contract', './manifest',
            './workspaceSource', './historySummary', './closure', './zipChecks', './zipArchive'],
          receiveJob: ['./jobDiscovery', './zipArchive', '../platform/fs', '../projectMetadata/format', '../projectMetadata/persistence', '../projectMetadata/remote',
            '../projectMetadata/journal', '../projectMetadata/source', './contract', './workspaceArchive', './manifest', './closure', './historySummary', './workspaceBases'],
        };
        const name = path.split(/[\\/]/).at(-1)!.replace(/\.ts$/, '');
        expect(imports.every(p => byFile[name]!.includes(p!)), path).toBe(true);
        expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (/[\\/](scene|domain)[\\/]/.test(path)) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const providerImports = path.replaceAll('\\', '/').endsWith('/scene/projectProvider.ts') ? [
          '../domain/projectContent', '../domain/projectGraphSupport', '../domain/projectMutableFields', '../domain/projectCandidates',
          '../domain/atomicHistory', '../domain/projectContentChecks', '../domain/projectProfile',
        ] : path.replaceAll('\\', '/').endsWith('/scene/projectMaterialRoutes.ts') ? ['../domain/projectGraphSupport'] :
          path.replaceAll('\\', '/').endsWith('/domain/pointPresentation.ts') ? ['../../docs/specs/profiles/point-binary-1.profile.json?raw',
            '../../docs/specs/profiles/point-dither-1.profile.json?raw', '../../docs/specs/profiles/point-smooth-1.profile.json?raw'] : [];
        expect(imports.every(p => p?.startsWith('./') || p === '../domain/values' || providerImports.includes(p!))).toBe(true);
      } else if (validationHost) {
        const byFile: Record<string, string[]> = {
          reviewView: ['../../projectFiles/content', '../../projectFiles/pointPly', 'three', '../../domain/projectGraphSupport', '../../domain/values', '../../domain/materialIntent', '../../projectPackage/reviewArchive', '../../projectFiles/glb', '../../projectFiles/glbOccurrences', '../../projectFiles/png', '../../projectFiles/validation', '../../projectFiles/initialProject', '../../scene/types', '../../ui/projectScene/captionListState', './modelTypes', './viewportModel', './viewHistory', './validationMaterials', '../../projectFiles/jpeg', '../../projectFiles/photo'],
          reviewWorkspace: ['../../ui/projectScene/captionListControls', '../../ui/projectScene/captionListState', '../../ui/projectScene/captionWindowControls', '../../ui/projectScene/captionWindowState', '../../ui/projectScene/navigationState', '../../ui/projectScene/viewState', '../../ui/projectScene/mediaPreview', './reviewView', './viewportHost'],
          savedHost: ['./metadataHost', './fixture'],
          validationModeHost: ['./validationHost', './savedHost', './historyProjection', './fixture'],
          validationHost: ['./gsProxyWorkflow', '../../platform/fs', '../../platform/projectLock', '../../projectMetadata/persistence', '../../projectMetadata/journal', '../../projectMetadata/commands',
            '../../projectMetadata/repository', '../../projectMetadata/blobStore', '../../projectMetadata/session', '../../projectMetadata/captionDeletion',
              '../../projectMetadata/assetDeletion', '../../projectMetadata/materialResolution', '../../projectFiles/creation', '../../projectFiles/nativeConversion', '../../projectFiles/frozenV1Conversion', '../../projectFiles/lociMyuConversion', '../../projectFiles/validation', '../../projectFiles/png',
            './metadataFixture', './validationProjection', './metadataIntent', './fixture', './historyProjection', './savedHost', './mediaHistory',
            '../../projectFiles/initialProject', '../../domain/values', './modelTypes', './viewHistory', '../../scene/resolve', './validationMaterials', '../../domain/projectGraphSupport', '../../domain/materialIntent', '../../projectFiles/receiveWorkspace', '../../projectFiles/sendWorkspace', '../../projectPackage/workspaceArchive', '../../projectPackage/cleanArchive', '../../projectPackage/zipArchive', '../../projectPackage/backupRestoreJob', '../../projectPackage/restoreControls', '../../projectPackage/reviewEdit', '../../projectPackage/reviewEditJob', '../../projectPackage/reviewEditControls', '../../projectPackage/backupArchive', '../../projectPackage/contract', './validationGeneration', '../../projectFiles/jpeg', '../../projectFiles/photo'],
          validationGeneration: ['../../platform/fs', '../../projectMetadata/generationScope', '../../projectPackage/backupRestoreJob',
            '../../projectPackage/restoreControls', '../../projectFiles/creation', '../../projectFiles/validation', './validationHost'],
          gsProxyWorkflow: ['../../projectMetadata/gsProxy','../../projectMetadata/persistence','../../domain/values','../../scene/projectProvider','../../projectFiles/content','../../projectFiles/initialProject','../../projectFiles/validation','./validationProjection','./mediaHistory'],
          validationCatalog: ['./validationHost', './validationGeneration', '../../projectFiles/receiveWorkspace', '../../projectFiles/sendWorkspace', '../../projectFiles/validation', '../../projectPackage/reviewEditControls'],
          validationWorkspace: ['../../assets/zipio', '../../projectPackage/contract', '../../projectFiles/pointPly', './productWorkspace', './metadataMaterialControls', '../../projectMetadata/persistence', '../../projectFiles/initialProject', '../../projectFiles/creation', '../../projectFiles/nativeConversion', '../../projectFiles/frozenV1Conversion', '../../projectFiles/lociMyuConversion',
            '../../projectFiles/validation', '../../projectPackage/workspaceArchive', '../../projectPackage/cleanArchive', '../../projectPackage/zipArchive', '../../projectPackage/backupArchive', '../../projectPackage/reviewEdit', '../../projectFiles/png', './validationHost', './validationModeHost', './savedHost', './validationCatalog', './metadataWorkspace', './metadataConflictControls', './metadataCaptionLifecycleControls', './metadataMembershipControls', './metadataAssetStatusControls', './modelCandidatePreview', './viewportHost', './validationReceiveControls', './reviewView', './reviewWorkspace', '../../projectFiles/jpeg', '../../projectFiles/photo', '../../ui/resumeReference'],
          validationReceiveControls: ['../../projectMetadata/format', './validationModeHost', '../../ui/projectScene/projectWorkspacePorts', './validationOutputControls'],
          validationOutputControls: ['./validationModeHost', '../../ui/projectScene/projectWorkspacePorts'],
          productWorkspace: ['../../ui/projectScene/projectWorkspace', '../../ui/projectScene/projectWorkspacePorts', '../../domain/values', './viewportModel', './viewportHost', './validationModeHost', './validationReceiveControls', './productSources', './viewHistory', './modelCandidatePreview', './metadataStartupControls', '../../scene/resolve'],
          viewCandidateLabels: ['../../scene/projectProvider'],
          productSources: ['./modelTypes', '../../projectMetadata/sceneAuthoring', '../../projectMetadata/startupScene', '../../projectMetadata/captionCandidates', '../../projectMetadata/captionDeletion', '../../projectMetadata/commands', '../../scene/types', '../../scene/resolve', '../../domain/values', '../../domain/materialIntent', '../../projectMetadata/materialResolution', '../../projectMetadata/assetStatus', '../../projectMetadata/membership', '../../projectMetadata/modelMembership', '../../projectMetadata/viewResolution', '../../projectMetadata/persistence', '../../ui/projectScene/materialState', '../../ui/projectScene/projectWorkspacePorts', '../../ui/projectScene/projectRead', './metadataViews', './viewHistory', './viewCandidateLabels', './modelTransform', './materialHistory', './validationMaterials', './materialReview', './mediaHistory', './modelClosure', './validationModeHost', './pinParent'],
          validationBrowser: ['./modelTypes', '../../platform/opfs', '../../platform/projectLock', '../../projectMetadata/blobStore', '../../projectMetadata/generationScope', '../../projectFiles/validation',
            './browserMetadataStorage', './validationHost', './validationCatalog', './validationWorkspace', './validationRender', './viewport', './viewportModel', './fixture', './browserUiState'],
          browserUiState: ['../../ui/context', '../../ui/resumeReference'],
          browserMetadataStorage: ['@automerge/automerge/slim', '@automerge/automerge/automerge.wasm?url', '@automerge/automerge-repo-storage-indexeddb'],
        };
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const name = path.split(/[\\/]/).at(-1)!.replace(/\.ts$/, '');
        expect(imports.every(p => byFile[name]!.includes(p!)), path).toBe(true);
        if (name === 'browserUiState') expect(source, path).not.toMatch(/\b(fetch|indexedDB|sessionStorage|serviceWorker|OpfsFS|OriginBlobStore|MetadataProjectSession)\b/);
        else if (name !== 'browserMetadataStorage') expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (validationDisplay) {
        const byFile: Record<string, string[]> = {
          modelTypes: ['../../domain/values', '../../scene/types', './modelClosure', './mediaHistory'],
          modelCandidatePreview: ['../../scene/projectProvider', '../../projectMetadata/assetStatus', '../../projectMetadata/records', '../../projectMetadata/format', './modelTypes', './viewportModel', './viewportHost'],
          validationProjection: ['../../projectFiles/modelFacts', '../../projectFiles/gsPly', '../../projectFiles/pointPly', '../../scene/projectProvider', '../../projectMetadata/records', '../../projectMetadata/format', '../../domain/projectGraphSupport', '../../projectFiles/validation', './fixture', './modelTypes'],
          validationRender: ['../../viewer/gsDecodeQueue', '../../projectFiles/gsPly', '../../viewer/compat180/proof', '../../viewer/compat180/sceneProof', '../../domain/pointPresentation', '../../viewer/pointSurface', '../../projectFiles/pointPly', 'three', 'three/addons/loaders/GLTFLoader.js', '../../viewer/loaders', '../../viewer/hardChroma', '../../projectFiles/glb', '../../projectFiles/content', '../../projectFiles/glbOccurrences', '../../domain/materialIntent', './modelTypes', './viewportPicking', './viewportModel', '../../domain/projectGraphSupport', '../../domain/values', './validationMaterials'],
          validationMaterials: ['../../domain/materialCoverage','../../domain/projectGraphSupport', '../../domain/materialIntent', '../../domain/projectProfile', '../../domain/values', '../../scene/types', './modelTypes'],
          validationPointCoverage: ['three', '../../viewer/hardChroma', './validationCoverage', './viewportPicking'],
          validationCoverage: ['three', '../../viewer/hardChroma', './viewportPicking'],
        };
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        expect(imports.every(p => byFile[path.split(/[\\/]/).at(-1)!.replace(/\.ts$/, '')]!.includes(p!)), path).toBe(true);
        expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (validationFiles) {
        const byFile: Record<string, string[]> = {
          validation: ['../core/json', '../domain/values', '../projectMetadata/format', '../projectMetadata/persistence'],
          meshSource: ['../../docs/specs/profiles/mesh-stl-1.profile.json?raw','../../docs/specs/profiles/mesh-ply-1.profile.json?raw','../../docs/specs/profiles/mesh-obj-1.profile.json?raw','../../docs/specs/profiles/mesh-gltf-1.profile.json?raw','../../docs/specs/profiles/mesh-conversion-8.goldens.json?raw','../domain/meshSource','../domain/values','./validation','./meshStl','./meshPly','./meshObj','./meshGltf','./png','./jpeg','./glb'],
          meshSourceSupport: ['../domain/meshSource','./validation'],
          meshSourceBinding: ['../domain/meshSource','../nativeGs/sha256'],
          meshDecode: ['../domain/meshSource','../domain/values','../viewer/meshSurface','../viewer/compat180/proof','../viewer/compat180/sceneProof','./legacy180Occurrences','./glbOccurrences','./meshSourceBinding','../viewer/rasterResources','../viewer/rasterLoadScope'],
          meshStl: ['../domain/meshSource','./validation','./meshSourceSupport'],
          meshPly: ['../domain/meshSource','./validation','./meshSourceSupport'],
          meshObj: ['../domain/meshSource','./validation','./meshSourceSupport'],
          meshGltf: ['../domain/meshSource','../domain/values','./png','./jpeg','./glb','./validation','./meshSourceSupport'],
          nativeSpatial: ['../domain/meshSource', '../../docs/specs/profiles/native-point-ply-rgb-1.profile.json?raw', '../../docs/specs/profiles/native-proxy-glb-1.profile.json?raw', '../../docs/specs/profiles/native-spatial-conversion-7.goldens.json?raw', '../domain/nativeSpatialSource', '../domain/projectGraphSupport', '../domain/values', '../projectMetadata/persistence', './pointPly'],
          nativeSpatialConversion: ['../domain/meshMaterialSource','./meshSource','./meshDecode','../domain/meshSource', '../nativeGs/portablePackage','../nativeGs/sha256','../nativeGs/schema','../nativeGs/materialSlots','../platform/fs','../projectMetadata/blobStore','../projectMetadata/source','../projectMetadata/journal','../projectMetadata/session','../projectMetadata/persistence','../domain/projectContentChecks','../domain/values','../scene/projectProvider','./nativeMapping','./nativeSpatial','./pointPly','./gsPly','./glb','./glbOccurrences','./content','./modelFacts','./photo','./initialProject','./creation','./validation','./png','./jpeg'],
          png: ['../viewer/rasterDimensions', '../viewer/rasterResources', './validation'],
          jpeg: ['./validation', './png', '../viewer/rasterResources', '../viewer/nativeJpegFrame'],
          photo: ['./jpeg', './png', './validation','../viewer/rasterResources'],
          media: ['./portableHeic', './photo','./png','./jpeg','./heic','./mediaContainer','./validation','../viewer/rasterResources'],
          portableHeic: ['./heic','./png','./validation','../domain/portableMedia','../viewer/rasterResources'],
          mediaContainer: ['./validation','./avcMedia'],
          avcMedia: ['./validation'],
          hevcMedia: ['./validation'],
          heic: ['./mediaContainer','./validation','./hevcMedia','../viewer/rasterResources'],
          glb: ['three-compat-180', '../nativeGs/sha256', '../domain/values', './png', './glbMaterials', './validation', './jpeg', '../viewer/rasterResources'],
          glbMaterials: ['../domain/values', './validation'],
          gsPly: ['../nativeGs/sha256', '../../docs/specs/profiles/gs-ply-f32le-sh0-4-1.profile.json?raw', '../../docs/specs/profiles/gs-ply-f32le-sh0-4-1.goldens.json?raw', '../domain/gsSource', '../domain/projectRecordFields', '../domain/values', './validation'],
          pointPly: ['./meshSource', './gsPly', '../../docs/specs/profiles/point-ply-rgb-1.profile.json?raw', '../domain/values', './validation', './glb', '../domain/pointPresentation'],
          glbOccurrences: ['./legacy180Occurrences', '../viewer/compat180/sceneProof', 'three', 'three/addons/loaders/GLTFLoader.js', '../domain/values', '../domain/projectGraphSupport', '../viewer/loaders', './glb', './png', './validation', './jpeg', '../viewer/rasterLoadScope', '../viewer/rasterResources'],
          legacy180Occurrences: ['../domain/meshSource','./meshSourceBinding','../nativeGs/sha256', '../viewer/compat180/sceneProof', 'three-compat-180', 'three-compat-180/addons/loaders/GLTFLoader.js', '../domain/values', '../domain/projectGraphSupport', '../viewer/compat180/resources', './glb', './png', './validation', './jpeg', '../viewer/rasterLoadScope', '../viewer/rasterResources'],
          rasterDecoders: ['../viewer/rasterDimensions','../viewer/rasterResources','./png','./jpeg','./validation','./photo','./media','./portableHeic','./heic'],
          initialProject: ['../domain/projectRecordFields', './media', '../domain/meshSource','./meshSource', '../projectPackage/contract', './gsPly', './pointPly', '../domain/projectGraphSupport', '../domain/projectRecords', '../domain/values', '../projectMetadata/persistence', '../projectMetadata/blobStore', './glb', './png', './validation', './jpeg', './photo'],
          content: ['./portableHeic', '../domain/projectRecords', '../domain/portableMedia', './media', '../domain/meshSource','./meshSource', './nativeSpatial', './bodyBudget', '../scene/projectProvider', './gsPly', './pointPly', '../platform/fs', '../domain/projectContentChecks', '../domain/projectGraphSupport', '../domain/values', '../domain/projectRecordFields', '../projectMetadata/contentEvidence', '../projectMetadata/blobInventory', '../projectMetadata/blobStore', '../projectMetadata/session', '../projectMetadata/persistence', './glb', './glbOccurrences', './png', './validation', './initialProject', './jpeg', './photo'],
          creation: ['./media', './gsPly', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/source', '../projectMetadata/session', '../projectMetadata/repository', '../projectMetadata/persistence', './content', './initialProject', './png', './validation', './modelFacts', './jpeg', './photo'],
          materialNormalization:['../domain/materialIntent','../domain/materialCoverage','../domain/meshMaterialSource','../domain/materialConversionNotice'],
          nativeMapping: ['../domain/materialIntent','./materialNormalization','../domain/meshMaterialSource','../domain/meshSource','./meshSource', './nativeSpatial', './gsPly', '../nativeGs/materialSlots', './glbOccurrences', '../nativeGs/schema', '../nativeGs/resolver', '../domain/projectRecords', '../domain/values', '../projectMetadata/persistence', './initialProject', './glb', './validation'],
          conversionContent: ['../domain/projectContentChecks', '../domain/projectGraphSupport', '../domain/values', './glb'],
          nativeConversion: ['./conversionContent', './materialNormalization','../domain/meshMaterialSource','./nativeSpatialConversion', '../nativeGs/materialSlots', './glbOccurrences', '../nativeGs/portablePackage', '../nativeGs/schema', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/source', '../projectMetadata/session', '../projectMetadata/persistence', '../scene/projectProvider', '../domain/projectGraphSupport', '../domain/values', './nativeMapping', './glb', './png', './initialProject', './content', './creation', './validation', './jpeg', './photo'],
          frozenV1Source: ['../domain/materialIntent','./materialNormalization','../domain/meshMaterialSource','../assets/zipio', '../core/manifest', '../core/jsonl', '../core/operationAdmission', '../core/reduce', '../core/schema', '../domain/values', '../projectMetadata/persistence', '../projectMetadata/blobStore', './content', './glb', './png', './validation', './jpeg', './photo', './glbOccurrences'],
          frozenV1Mapping: ['../domain/projectRecords', '../domain/values', '../projectMetadata/persistence', './initialProject', './frozenV1Source', './validation'],
          frozenV1Conversion: ['./conversionContent', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/source', '../projectMetadata/session', '../projectMetadata/persistence', '../domain/values', '../scene/projectProvider', './content', './creation', './frozenV1Source', './frozenV1Mapping', './png', './validation', './jpeg', './photo'],
          streamSource: ['../platform/fs', '../nativeGs/sha256'],
          lociMyuCatalog: ['../assets/importWizard', '../assets/zipio', '../viewer/loaders', '../io/xlsx', '../io/csv', '../io/locimyu', './validation'],
          lociMyuSource: ['../domain/materialIntent','./materialNormalization','../domain/meshMaterialSource','../assets/zipio', '../assets/importWizard', './lociMyuCatalog', '../io/csv', '../io/locimyu', '../domain/values', '../projectMetadata/persistence', '../projectMetadata/blobStore', './glb', './png', './validation', './jpeg', './photo'],
          lociMyuMapping: ['../domain/projectRecords', '../domain/values', '../io/locimyu', '../projectMetadata/persistence', './initialProject', './lociMyuSource', './validation'],
          lociMyuConversion: ['./conversionContent', '../platform/fs', '../projectMetadata/blobStore', '../projectMetadata/source', '../projectMetadata/session', '../projectMetadata/persistence', '../domain/values', '../scene/projectProvider', './streamSource', './creation', './lociMyuSource', './lociMyuMapping', './png', './validation', './jpeg', './photo'],
          bodyBudget: ['../domain/portableMedia', '../scene/projectProvider','../domain/values','../projectMetadata/records','./validation'],
          modelFacts: ['../domain/portableMedia', '../domain/meshSource', '../domain/nativeSpatialSource', '../domain/projectGraphSupport', './bodyBudget', './pointPly', '../domain/pointSource', '../scene/types', '../scene/resolve', '../scene/projectProvider', '../projectMetadata/session', '../projectMetadata/source', '../projectMetadata/persistence', '../domain/projectContentChecks', '../domain/projectRecordFields', '../domain/projectRecords', '../domain/values', './validation', './content'],
          receiveWorkspace: ['../platform/fs', '../platform/projectLock', '../projectMetadata/session', '../projectMetadata/format', '../projectPackage/receiveJob', '../projectPackage/cleanInputJob', './validation', '../projectMetadata/journal', '../projectMetadata/persistence', '../projectMetadata/blobStore', '../projectPackage/contract', '../projectPackage/zipArchive', '../projectPackage/contributionReceiveJob', '../projectPackage/receiveJobs', '../projectPackage/manifest', '../projectPackage/reviewEditControls'],
          sendWorkspace: ['../platform/outputArtifactLock', '../projectMetadata/requiredCapabilities', '../platform/fs', '../projectMetadata/session', '../projectMetadata/blobStore', '../projectMetadata/format', '../projectMetadata/persistence',
            '../projectPackage/outputJob', '../projectPackage/contributionOutputJob', '../projectPackage/backupOutputJob', '../projectPackage/cleanOutputJob', '../projectPackage/reviewOutputJob', '../projectPackage/reviewSelection', '../projectPackage/protectedInventory', '../projectPackage/contract', '../projectPackage/outputJobs', '../projectPackage/contributionSource', '../projectPackage/workspaceBases', './receiveWorkspace', './validation'],
        };
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        expect(imports.every(p => byFile[path.split(/[\\/]/).at(-1)!.replace(/\.ts$/, '')]!.includes(p!)), path).toBe(true);
        expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (metadataFoundation) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const permitted = ['./requiredCapabilities', './editorAttribution', '@automerge/automerge/slim', '../core/json', '../domain/atomicHistory',
          '../domain/projectGraphSupport', '../domain/projectRecords', '../domain/projectRecordFields',
          './pointAnchorProof', '../domain/values', '../domain/projectCandidates', '../domain/projectMutableFields', '../domain/projectProfile', '../scene/projectProvider', './commands', './format'];
        expect(imports.every(p => permitted.includes(p!)), path).toBe(true);
        expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (metadataService) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const byFile: Record<string, string[]> = {
          // Repository type only: binds the read callback's FS/factory pair; no runtime Repo dependency.
          editorAttribution: ['../core/json', '../domain/projectGraphSupport', '../domain/values'],
          requiredCapabilities: [],
          pointAnchorProof: ['./source', './commands', './persistence', './format'],
          captionReactivation: ['../domain/portableMedia', '../domain/values', '../domain/projectGraphSupport', '../domain/projectCandidates', './source', './format', './persistence'],
          captionUndo: ['./records', '../domain/values', '../domain/projectGraphSupport', '../domain/projectMutableFields', '../domain/projectRecordFields', '../scene/projectProvider', './membership', './captionAuthoring', './format', './commands'],
          captionAuthoring: ['../domain/projectRecordFields', '../domain/projectMutableFields', '../domain/projectGraphSupport', '../domain/captionText', '../domain/values', '../scene/projectProvider', './membership', './format', './commands'],
          sceneOrganization: ['../domain/projectRecordFields', '../domain/projectMutableFields', '../domain/projectGraphSupport', '../domain/values', '../scene/projectProvider', '../scene/projectMaterialRoutes', './membership', './captionAuthoring', './format', './commands'],
          persistence: ['../core/json', '../domain/projectGraphSupport', '../domain/values', '../platform/fs', './format', './repository'],
          generationScope: ['../platform/fs', './format', './persistence', './repository'],
          repository: ['@automerge/automerge/slim', '@automerge/automerge-repo/slim', '../platform/fs', './format', './persistence', './source'],
          closedLocal: ['@automerge/automerge/slim', '../projectPackage/contract', './journal', '../platform/fs', './format', './persistence'],
          journal: ['./closedLocal', './requiredCapabilities', './editorAttribution', '@automerge/automerge/slim', '../platform/fs', '../domain/values', '../domain/projectRecordFields', './format', './source', './persistence', './remote', './packageRemote', '../projectPackage/contributionEvidence', '../projectPackage/manifest', '../projectPackage/contract', '../projectPackage/sceneAppend'],
          remote: ['@automerge/automerge/slim', '../domain/values', './format', './source', './persistence'],
          packageRemote: ['./requiredCapabilities', './editorAttribution', '../domain/values', '../projectPackage/manifest', '../projectPackage/contract', './format', './source', './remote', './persistence', '../projectPackage/contributionEvidence', '../projectPackage/backupEvidence'],
          records: ['../domain/projectRecords', '../domain/projectRecordFields', '../domain/projectGraphSupport', '../scene/projectProvider', './format'],
          assetStatus: ['../domain/projectMutableFields', '../domain/projectRecords', '../domain/projectRecordFields', '../domain/projectGraphSupport',
            '../domain/values', '../scene/types', '../scene/projectProvider', './format'],
          membership: ['../domain/projectCandidates', '../domain/projectMutableFields', '../domain/projectRecordFields', '../domain/projectRecords',
            '../domain/projectGraphSupport', '../domain/values', '../scene/projectProvider', './commands', './format'],
          modelMembership: ['../domain/pointSource', '../domain/nativeSpatialSource', '../domain/gsSource', '../domain/projectRecords', '../domain/projectRecordFields', '../domain/projectMutableFields', '../domain/projectGraphSupport',
            '../domain/values', '../scene/projectProvider', './membership', './commands', './format', './records'],
          modelAddition: ['../domain/gsSource', '../domain/pointSource', '../domain/projectRecords', '../domain/projectRecordFields', '../domain/projectMutableFields', '../domain/projectGraphSupport',
            '../domain/values', '../scene/projectProvider', './membership', './commands', './format'],
          gsProxy: ['../domain/meshSource','../domain/projectRecords','../domain/projectRecordFields','../domain/gsSource','../domain/projectGraphSupport','../domain/values','../scene/projectProvider','../scene/resolve','./membership','./records','./commands','./format'],
          modelReplacement: ['../domain/gsSource', '../domain/pointSource', '../domain/meshSource','../domain/projectRecords', '../domain/projectRecordFields', '../domain/projectGraphSupport',
            '../domain/values', '../scene/projectProvider', '../scene/resolve', './membership', './records', './commands', './format'],
          captionCandidates: ['../scene/projectProvider', '../domain/projectMutableFields', '../domain/projectRecordFields', './membership', './format', './records'],
          captionDeletion: ['../scene/commands', '../scene/projectProvider', '../domain/projectRecordFields', './membership', './format', './commands', '../domain/projectMutableFields', '../domain/values'],
          assetDeletion: ['../scene/commands', '../scene/projectProvider', '../domain/projectCandidates', '../domain/projectRecordFields', '../domain/projectGraphSupport', './membership', './format', './commands'],
          sceneAuthoring: ['../scene/commands', '../scene/projectProvider', '../domain/projectRecordFields', '../domain/projectMutableFields',
            '../domain/projectRecords', '../domain/values', './membership', './commands', './format'],
          viewResolution: ['../scene/projectProvider', '../domain/projectRecordFields', '../domain/projectMutableFields',
            '../domain/values', './membership', './commands', './format'],
          materialResolution: ['../domain/meshMaterialSource','../domain/projectRecordFields', '../domain/projectMutableFields', '../domain/projectGraphSupport', '../domain/projectProfile', '../domain/materialIntent',
            '../domain/values', '../scene/projectProvider', '../scene/projectMaterialRoutes', './membership', './records', './format', './commands'],
          contentEvidence: ['../domain/projectContentChecks', '../domain/values', '../platform/fs', './format', './persistence'],
          blobStream: ['../core/taskYield', '../nativeGs/sha256'],
          blobStore: ['../platform/fs', '../platform/projectLock', '../domain/projectRecordFields', '../domain/values', './format', './persistence', './blobStream'],
          blobInventory: ['../domain/portableMedia', '../domain/projectContentChecks', '../domain/values', './contentEvidence', './format', './blobStore', './persistence'],
          session: ['./closedLocal', '../platform/outputArtifactLock', '../projectPackage/outputAttempts', './requiredCapabilities', '../domain/portableMedia', './editorAttribution', './captionReactivation', '../scene/types', './pointAnchorProof', '@automerge/automerge/slim', '../platform/fs', '../domain/values', '../domain/projectContentChecks', '../domain/captionText', '../scene/projectProvider',
            './format', './source', './repository', './journal', './persistence', './commands', './remote', './packageRemote', '../projectPackage/receiveJob', '../projectPackage/manifest', '../projectPackage/reviewEditControls', '../projectPackage/reviewCopyInput', '../projectPackage/reviewArchive', '../projectPackage/sceneAppend', '../projectPackage/zipArchive',
            './blobStore', '../projectPackage/outputJob', '../projectPackage/contributionOutputJob', '../projectPackage/backupOutputJob', '../projectPackage/backupSource', '../projectPackage/cleanOutputJob', '../projectPackage/reviewOutputJob', '../projectPackage/reviewSource', '../projectPackage/reviewSelection', '../projectPackage/reviewSnapshot', '../projectPackage/cleanInputJob', '../projectPackage/cleanSource', '../projectPackage/cleanRecords', '../projectPackage/contributionSource', '../projectPackage/outputJobs', '../projectPackage/workspaceBases', '../projectPackage/workspaceSource', '../projectPackage/protectedInventory', '../projectPackage/contract', '../projectPackage/contributionReceiveJob', '../projectPackage/contributionEvidence', '../projectPackage/receiveJobs', '../projectPackage/backupRestoreJob', '../projectPackage/outputIntegrityRead'],
          startupScene: ['../scene/projectProvider', '../domain/projectRecords', '../domain/projectRecordFields', './membership', './format'],
          commands: ['./captionUndo', '../domain/alignment', './captionAuthoring', './sceneOrganization', '../domain/meshMaterialSource','./gsProxy', './materialResolution', '../domain/values', '../domain/projectMutableFields', '../domain/projectRecordFields', '../domain/projectRecords', '../domain/projectGraphSupport',
            '../domain/materialIntent', '../domain/captionText', '../scene/projectMaterialRoutes', '../scene/commands', '../scene/resolve', '../scene/types', '../scene/projectProvider', './format', './membership', './records', './assetStatus', './modelMembership', './captionCandidates', './sceneAuthoring', './viewResolution', './captionDeletion', './assetDeletion', './startupScene', './modelAddition', './modelReplacement'],
        };
        const name = path.split(/[\\/]/).at(-1)!.replace(/\.ts$/, '');
        expect(imports.every(p => byFile[name]!.includes(p!)), path).toBe(true);
        expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (/[\\/]harness[\\/]projectScene[\\/]metadata(Fixture|Storage|Host|Browser|Intent|Views|Materials|Media|Models|ModelFacts|ModelRecords|ReceiveControls|ConflictControls|MaterialControls|CaptionLifecycleControls|MembershipControls|AssetStatusControls|Workspace|StartupControls)\.ts$/.test(path)) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const byFile: Record<string, string[]> = {
          metadataFixture: ['./fixture', './modelFixture', './modelClosure', '../../domain/values', '../../scene/projectProvider',
            '../../scene/types', '../../projectMetadata/source', '../../projectMetadata/persistence', './metadataViews', './metadataMaterials', './metadataMedia', './mediaHistory', './metadataModels', './modelTypes'],
          metadataStorage: ['../../platform/fs', '../../domain/projectContentChecks', '../../domain/values', '../../projectMetadata/contentEvidence',
            '../../projectMetadata/source', '../../projectMetadata/persistence', '../../projectMetadata/session', './metadataFixture', './mediaHistory', './modelClosure', '../../domain/projectCandidates', './metadataModelRecords'],
          metadataHost: ['../../platform/fs', '../../platform/projectLock', '../../projectMetadata/session', '../../projectMetadata/repository',
            '../../projectMetadata/persistence', '../../projectMetadata/journal', './metadataFixture', './metadataStorage', './historyProjection', './metadataIntent', '../../projectMetadata/remote', './fixture', '../../projectMetadata/commands', '../../scene/projectProvider', './modelClosure', '../../domain/values', './metadataModelFacts', '../../projectMetadata/captionDeletion', '../../projectMetadata/assetDeletion'],
          metadataReceiveControls: ['./metadataHost', './session', './metadataConflictControls', './metadataMembershipControls', './metadataAssetStatusControls', './metadataCaptionLifecycleControls'],
          metadataCaptionLifecycleControls: ['./savedHost', './session', '../../projectMetadata/captionDeletion', '../../projectMetadata/persistence', '../../scene/types'],
          metadataMaterialControls: ['./savedHost', './session', '../../projectMetadata/materialResolution', './materialReview', './modelClosure',
            './validationMaterials', '../../projectMetadata/persistence', '../../domain/values'],
          metadataAssetStatusControls: ['three', './savedHost', './session', '../../projectMetadata/assetStatus', './modelFixture', './modelCandidatePreview'],
            // Same approved conflict form: complete Scene/View candidates and pure input validation only.
          metadataConflictControls: ['./savedHost', './session', '../../projectMetadata/captionCandidates', '../../scene/types',
              '../../projectMetadata/sceneAuthoring', '../../domain/values', '../../projectMetadata/viewResolution', './viewCandidateLabels'],
          metadataMembershipControls: ['./savedHost', './session', '../../projectMetadata/membership', '../../projectMetadata/persistence',
            '../../projectMetadata/modelMembership'],
          metadataIntent: ['../../core/json', '../../domain/values', '../../domain/captionText', '../../scene/types', '../../projectMetadata/commands', './fixture', './metadataFixture', './mediaHistory', './modelClosure', './modelHistory'],
          metadataModels: ['../../scene/projectProvider', './modelClosure', './modelFixture', '../../projectMetadata/records', '../../projectMetadata/format', './metadataModelRecords'],
          metadataModelRecords: ['../../domain/projectRecords', '../../domain/projectRecordFields', '../../domain/projectGraphSupport', '../../domain/values', './modelClosure', './modelFixture'],
          metadataModelFacts: ['../../scene/projectProvider', '../../projectMetadata/session', '../../projectMetadata/persistence', '../../domain/projectContentChecks',
            './metadataFixture', './metadataStorage', './metadataModelRecords'],
          metadataMedia: ['../../scene/projectProvider', '../../scene/types', '../../domain/projectGraphSupport', './historyPort', './mediaHistory'],
          metadataViews: ['../../scene/projectProvider', '../../scene/types', '../../domain/projectGraphSupport', '../../domain/values', './viewHistory', './historyPort'],
          metadataMaterials: ['../../scene/projectProvider', '../../scene/projectMaterialRoutes', '../../scene/types', '../../domain/projectGraphSupport',
            '../../domain/materialIntent', './materialHistory', './historyPort'],
          // Same approved development entry, including recovery before a Scene/session exists.
          metadataWorkspace: ['./metadataHost', './session', './workspace', './viewportHost', './metadataReceiveControls', './metadataStartupControls', '../../scene/resolve', './savedHost'],
          metadataStartupControls: ['./savedHost', './session', './acknowledgment', '../../projectMetadata/startupScene'],
          metadataBrowser: ['./browserMetadataStorage',
            '../../platform/opfs', '../../platform/projectLock', './metadataHost', './viewport', './metadataWorkspace'],
        };
        const name = path.split(/[\\/]/).at(-1)!.replace(/\.ts$/, '');
        expect(imports.every(p => byFile[name]!.includes(p!)), path).toBe(true);
        if (name !== 'metadataBrowser') expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (/[\\/]ui[\\/]projectScene[\\/]/.test(path)) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        // 05 §13.3 permits the existing side-effect-free presentation helper,
        // not the Native controller/schema runtime or a general Native dependency.
        const shared = ['../../scene/types', '../../domain/captionText', '../../domain/values', '../../domain/materialIntent', '../../nativeGs/backgroundColor'];
        if (normalizedPath === 'src/ui/projectScene/offlineControls.ts') shared.push('../../platform/desktopOfflinePorts');
        if (productComposition) shared.push('../../projectMetadata/commands', '../../scene/projectProvider', '../../scene/resolve');
        if (/[\\/](projectWorkspacePorts|projectOrganization)\.ts$/.test(path)) shared.push('../../projectMetadata/captionAuthoring', '../../projectMetadata/captionUndo');
        if (path.replaceAll('\\', '/').endsWith('/projectModels.ts')) shared.push('../../domain/alignment');
        if (path.replaceAll('\\', '/').endsWith('/projectWorkspacePorts.ts')) shared.push('../../scene/commands');
        if (['src/ui/projectScene/projectWorkspacePorts.ts','src/ui/projectScene/mediaPreview.ts','src/ui/projectScene/mediaPreviewResources.ts'].includes(normalizedPath)) shared.push('../../viewer/rasterResources');
        if (normalizedPath === 'src/ui/projectScene/mediaPreviewResources.ts') shared.push('../../viewer/rasterDimensions');
        if (path.replaceAll('\\', '/').endsWith('/projectRead.ts')) shared.push('../../domain/projectGraphSupport');
        if (normalizedPath === 'src/ui/projectScene/projectMedia.ts') shared.push('../../domain/portableMedia');
        if (path.replaceAll('\\', '/').endsWith('/materialState.ts')) shared.push('../../domain/projectProfile');
        if (path.replaceAll('\\', '/').endsWith('/conversionNotice.ts')) shared.push('../../domain/materialConversionNotice');
        expect(imports.every(p => p?.startsWith('./') || shared.includes(p!)), path).toBe(true);
      } else if (/[\\/]harness[\\/]projectScene[\\/](fixture|session|workspace|entry|validationEntry|historyPort|historyProjection|teamWorkspace|modelFixture|modelClosure|modelHistory|developmentControls|membershipResolution|viewportPointPicking|viewportPicking|viewport|viewportHost|viewportModel|pinParent|viewHistory|viewSession|materialHistory|materialSession|materialReview|mediaHistory|mediaSession|mediaControls|mediaPresentation)\.ts$/.test(path)) {
        const imports = [...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m => m[2]);
        const permitted = ['../../scene/types', '../../scene/commands', '../../scene/resolve',
          '../../ui/projectScene/navigationState', '../../ui/projectScene/navigationControls',
          '../../ui/projectScene/captionListState', '../../ui/projectScene/captionListControls',
          '../../ui/projectScene/captionDetailState', '../../ui/projectScene/captionDetailControls',
          '../../ui/projectScene/captionWindowState', '../../ui/projectScene/captionWindowControls',
          '../../ui/projectScene/captionIncludeState', '../../ui/projectScene/captionIncludeControls',
          '../../ui/projectScene/pinModeState', '../../ui/projectScene/pinModeControls',
          '../../ui/projectScene/modelListState', '../../ui/projectScene/modelListControls'];
        if (/[\\/](viewport(?:Model|PointPicking|Picking)?|pinParent)\.ts$/.test(path)) permitted.push('three');
        if (/[\\/](entry|validationEntry)\.ts$/.test(path)) permitted.push(...['captionList','captionDetail','modelList','captionActions','viewControls','materialControls','projectWorkspace'].map(name=>'../../ui/projectScene/'+name+'.css'));
        if (/[\\/](viewport|viewportPicking)\.ts$/.test(path)) permitted.push('../../viewer/hardChroma');
        if (path.replaceAll('\\', '/').endsWith('/viewport.ts')) permitted.push('three/addons/controls/OrbitControls.js');
        if (/[\\/](viewportHost|viewSession)\.ts$/.test(path)) permitted.push('../../ui/projectScene/viewControls', '../../ui/projectScene/viewState',
          '../../ui/projectScene/viewAuthoringState', '../../ui/projectScene/viewAuthoringControls');
        // V04 mounts the existing pure background planner in this host only.
        // Native presentation stays behind the UI boundary; no controller/storage import.
        if (path.replaceAll('\\', '/').endsWith('/viewSession.ts')) permitted.push('../../ui/projectScene/viewBackgroundState');
        if (/[\\/](viewport|viewportPointPicking|viewportPicking)\.ts$/.test(path)) permitted.push('../../domain/pointPresentation');
        if (path.replaceAll('\\', '/').endsWith('/viewHistory.ts')) permitted.push('../../domain/values');
        if (path.replaceAll('\\', '/').endsWith('/mediaHistory.ts')) permitted.push('../../domain/values');
        if (path.replaceAll('\\', '/').endsWith('/fixture.ts')) permitted.push('../../domain/projectProfile');
        if (path.replaceAll('\\', '/').endsWith('/historyPort.ts')) {
          // Evidence sidecar type only; this does not admit a runtime provider.
          const typeOnly = "import type { AtomicHistory } from '../../domain/atomicHistory';";
          expect(source).toContain(typeOnly);
          expect(source.replace(typeOnly, '')).not.toContain('../../domain/atomicHistory');
          permitted.push('../../domain/atomicHistory');
        }
        if (/[\\/](materialHistory|materialSession|viewportModel)\.ts$/.test(path)) permitted.push('../../domain/materialIntent');
        if (path.replaceAll('\\', '/').endsWith('/materialHistory.ts')) permitted.push('../../domain/materialRecords');
        if (/[\\/](materialSession|session)\.ts$/.test(path)) permitted.push('../../ui/projectScene/materialState');
        if (path.replaceAll('\\', '/').endsWith('/workspace.ts')) permitted.push('../../ui/projectScene/materialControls');
        // I04 adds UI-only verified-image presentation, not a binary/storage reader.
        if (/[\\/](workspace|viewportHost|mediaControls|mediaPresentation)\.ts$/.test(path)) permitted.push('../../ui/projectScene/mediaPreview');
        if (path.replaceAll('\\', '/').endsWith('/modelClosure.ts')) {
          // Exact fixture canonicalization/hash helpers only; no Native controller or storage.
          permitted.push('../../domain/values', '../../nativeGs/sha256');
        }
        if (path.replaceAll('\\', '/').endsWith('/entry.ts')) {
          permitted.push('../../../poc/scene-history/development-browser');
          expect(source).toContain("if (import.meta.env.DEV) {");
        }
        if (path.replaceAll('\\', '/').endsWith('/validationEntry.ts')) {
          expect(source).toContain("if (import.meta.env.MODE !== 'project-scene-validation') throw");
          expect(source).not.toMatch(/(?:metadataBrowser|development-browser|createDevelopmentWorkspace|createTeamWorkspace|searchParams\.get\(['"](?:mode|storage)['"]\))/);
        }
        if (/[\\/](entry|validationEntry)\.ts$/.test(path)) permitted.push(...['captionList','captionDetail','modelList','captionActions','viewControls','materialControls','projectWorkspace'].map(name=>'../../ui/projectScene/'+name+'.css'));
        if (/[\\/](viewport|viewportPicking)\.ts$/.test(path)) permitted.push('../../viewer/gsRender', '../../viewer/gsDecodeQueue');
        if(normalizedPath==='src/harness/projectScene/mediaHistory.ts')permitted.push('../../projectScene/mediaDisplay');
        expect(imports.every(p => p?.startsWith('./') || permitted.includes(p!)), path).toBe(true);
        expect(source, path).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (['compositionPolicy','targetBudget','smoothMaterial','smoothComposite'].some(name=>normalizedPath===`src/viewer/${name}.ts`)) {
        const byFile:Record<string,readonly string[]>={
          compositionPolicy:['../../docs/specs/profiles/desktop-smooth-mrt-1.policy.json?raw','../../docs/specs/profiles/desktop-smooth-mrt-1.goldens.json?raw'],
          targetBudget:['./compositionPolicy'],smoothMaterial:['three','./hardChroma','./compositionPolicy','./virtualMap'],
          smoothComposite:['three','./gsRender','./compositionPolicy','./smoothMaterial','./hardChroma','./targetBudget']};
        const name=normalizedPath.split('/').at(-1)!.replace('.ts','');
        const imports=[...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m=>m[2]);
        expect(imports.sort()).toEqual([...byFile[name]!].sort());
        expect(source).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (path.replaceAll('\\', '/') === 'src/viewer/gsPacked.ts') {
        const imports=[...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m=>m[1]);
        expect(imports.sort()).toEqual(['gaussian-splat-lite','../domain/gsSource'].sort());
        expect(source).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (path.replaceAll('\\', '/') === 'src/viewer/gsRender.ts') {
        const imports=[...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m=>m[2]);
        expect(imports.sort()).toEqual(['three','gaussian-splat-lite','../../docs/specs/profiles/gs-gsl-webgl2-packed-linear-1.profile.json?raw','../../docs/specs/profiles/gs-gsl-webgl2-packed-linear-1.goldens.json?raw','./gsDecodeQueue','./gsPacked','./targetBudget'].sort());
        expect(source).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (normalizedPath === 'src/viewer/meshSurface.ts') {
        const imports=[...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m=>m[1]);
        expect(imports.sort()).toEqual(['three','../domain/meshSource','./compat180/resources'].sort());
        expect(source).not.toMatch(/\b(fetch|indexedDB|localStorage|sessionStorage|serviceWorker)\b/);
      } else if (path.replaceAll('\\', '/') === 'src/viewer/pointSurface.ts') {
        const imports = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(m => m[1]);
        expect(imports.sort()).toEqual(['../domain/pointPresentation', 'three']);
      } else if (path.replaceAll('\\', '/') === 'src/dev-entry.ts') {
        expect(source.replaceAll('\r\n', '\n')).toContain("if (import.meta.env.MODE === 'project-scene-validation') {\n  await import('./harness/projectScene/validationEntry');\n} else {");
        expect(source.replaceAll('\r\n', '\n')).toContain("} else if (mode === 'project-scene') {\n    await import('./harness/projectScene/entry');");
        expect([...source.matchAll(/(?:from\s+|import\s*\()['"]([^'"]*\/(?:scene|domain|projectScene)\/[^'"]+)['"]/g)].map(m => m[1]))
          .toEqual(['./harness/projectScene/validationEntry', './harness/projectScene/entry']);
      } else if(normalizedPath==='src/main.ts'){
        expect(source).toContain("if(import.meta.env.MODE==='project-scene-offline'){");
        expect(source).toContain("}else if(import.meta.env.MODE==='project-scene-desktop'){");
        expect([...source.matchAll(/(?:from\s+|import\s*\(\s*|import\s+)(['"])([^'"]+)\1/g)].map(m=>m[2]))
          .toEqual(['./ui/style.css','./projectScene/offlineEntry','./projectScene/desktopEntry','./nativeGs/app','./ui/app']);
      } else expect(source).not.toMatch(/(?:from\s+|import\s*\()['"][^'"]*\/(scene|domain|projectScene)\//);
    }
    const backgroundHelper = readFileSync('src/nativeGs/backgroundColor.ts', 'utf8');
    expect(backgroundHelper).not.toMatch(/^\s*import(?!\s+type\b)/m);
    expect(backgroundHelper).not.toMatch(/\bimport\s*\(|\bexport\s+[^;]*\bfrom\s+['"]/);
  });
});
