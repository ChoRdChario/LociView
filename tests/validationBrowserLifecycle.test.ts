import {describe,it,expect,vi} from 'vitest';
import {applyInitialStartupDemand,createValidationBrowserDisposal} from '../src/projectScene/validationBrowser';
import {COMPACT_WORKSPACE_LAYOUT_QUERY,MOBILE_WORKSPACE_LAYOUT_QUERY,isCompactWorkspaceLayout,isInitialWorkspaceStageVisible} from '../src/ui/projectScene/projectWorkspacePorts';
import {createSyntheticProject} from '../src/harness/projectScene/fixture';
import {syntheticVersions} from '../src/harness/projectScene/modelFixture';

describe('browser workspace owned disposal',()=>{
  it.each([true,false,undefined])('retires the renderer before closing the workspace only for a final pagehide (%s)',async persisted=>{
    const departure=new AbortController(), closed:boolean[]=[];
    const dispose=createValidationBrowserDisposal({departure,detach(){},workspace:async()=>{closed.push(departure.signal.aborted);},raster(){}});
    await dispose(persisted===undefined ? undefined : {persisted} as PageTransitionEvent);
    expect(closed).toEqual([persisted===false]);
  });
  it.each(['detach','workspace','raster'] as const)('attempts all owners and preserves a %s failure',async failing=>{
    const calls:string[]=[],error=Error(failing);
    const action=(name:string)=>{calls.push(name);if(name===failing)throw error;};
    const dispose=createValidationBrowserDisposal({detach:()=>action('detach'),workspace:async()=>action('workspace'),raster:async()=>action('raster')});
    const close=dispose();expect(dispose()).toBe(close);const failure=await close.catch(e=>e);
    expect(calls).toEqual(['detach','workspace','raster']);expect(failure).toBeInstanceOf(AggregateError);expect(failure.errors).toEqual([error]);expect(dispose()).toBe(close);
  });
  it('keeps earlier detach and workspace errors and still releases raster',async()=>{
    const first=Error('workspace failed'),second=Error('workspace failed again'),raster=vi.fn(async()=>{});
    const dispose=createValidationBrowserDisposal({detach(){throw first;},workspace:async()=>{throw second;},raster});
    const failure=await dispose().catch(e=>e);expect(failure.errors).toEqual([first,second]);expect(raster).toHaveBeenCalledOnce();
  });
  it('detaches before waiting, coalesces reentry and releases raster after workspace',async()=>{
    const calls:string[]=[];let finish!:()=>void,dispose!:()=>Promise<void>,reentrant:Promise<void>|undefined;
    const held=new Promise<void>(resolve=>{finish=resolve;});
    dispose=createValidationBrowserDisposal({detach(){calls.push('detach');reentrant=dispose();},workspace:async()=>{calls.push('workspace');await held;},raster:async()=>{calls.push('raster');}});
    const closing=dispose();expect(reentrant).toBe(closing);expect(calls).toEqual(['detach','workspace']);finish();await closing;expect(calls).toEqual(['detach','workspace','raster']);expect(dispose()).toBe(closing);
  });
});

describe('initial workspace layout and startup demand visibility', () => {
  const docWith = (matches: (query: string) => boolean, hidden = false): Document => ({
    hidden,
    defaultView: { matchMedia: (query: string) => ({ matches: matches(query) }) },
  } as unknown as Document);

  it('matches projectWorkspace compact and mobile queries identically across desktop, compact, coarse portrait, coarse landscape, and hidden tab', () => {
    const pcWide = docWith(() => false);
    expect(isCompactWorkspaceLayout(pcWide)).toBe(false);
    expect(isInitialWorkspaceStageVisible(pcWide)).toBe(true);

    const compactNarrow = docWith(q => q === COMPACT_WORKSPACE_LAYOUT_QUERY);
    expect(isCompactWorkspaceLayout(compactNarrow)).toBe(true);
    expect(isInitialWorkspaceStageVisible(compactNarrow)).toBe(false);

    const coarsePortrait = docWith(q => q === MOBILE_WORKSPACE_LAYOUT_QUERY || q === COMPACT_WORKSPACE_LAYOUT_QUERY);
    expect(isCompactWorkspaceLayout(coarsePortrait)).toBe(true);
    expect(isInitialWorkspaceStageVisible(coarsePortrait)).toBe(false);

    // Coarse landscape (<=950x480) is >760px wide so COMPACT_WORKSPACE_LAYOUT_QUERY is false while MOBILE_WORKSPACE_LAYOUT_QUERY matches.
    const coarseLandscape = docWith(q => q === MOBILE_WORKSPACE_LAYOUT_QUERY);
    expect(isCompactWorkspaceLayout(coarseLandscape)).toBe(true);
    expect(isInitialWorkspaceStageVisible(coarseLandscape)).toBe(false);

    const hiddenTab = docWith(() => false, true);
    expect(isCompactWorkspaceLayout(hiddenTab)).toBe(false);
    expect(isInitialWorkspaceStageVisible(hiddenTab)).toBe(false);
  });

  it('calls resident.demand only when enabled on startup scene saved models', () => {
    const base = createSyntheticProject();
    const initial = {
      ...base,
      modelVersions: syntheticVersions.map(v => ({ ...v, closure: { ...v.closure, shape: 'saved-glb' as const } })),
    } as unknown as Parameters<typeof applyInitialStartupDemand>[1];
    const demand = vi.fn();

    applyInitialStartupDemand({ demand }, initial, false);
    expect(demand).not.toHaveBeenCalled();

    applyInitialStartupDemand({ demand }, initial, true);
    expect(demand).toHaveBeenCalledTimes(1);
    expect(demand.mock.calls[0]![0].length).toBeGreaterThan(0);
  });
});
