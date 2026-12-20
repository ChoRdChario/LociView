import { describe, expect, it, vi } from 'vitest';
import { value } from '../../src/scene/types';
import type { CaptionListSource } from '../../src/ui/projectScene/captionListState';
import { captionWindowPlanIsCurrent, captionWindowView, newCaptionWindowMemory, planCaptionWindow,
  type CaptionWindowIntent, type CaptionWindowMemory } from '../../src/ui/projectScene/captionWindowState';
import { avoidStageCameraOverlap, createCaptionWindowControls } from '../../src/ui/projectScene/captionWindowControls';
import { RecordedDocument, record } from './domRecorder';

const a = 'cap_' + '1'.repeat(32), b = 'cap_' + '2'.repeat(32), sceneA = 'scn_' + '1'.repeat(32), sceneB = 'scn_' + '2'.repeat(32);
const source: CaptionListSource = { kind: 'ready', token: 'one', sceneId: sceneA,
  captions: [a, b].map(id => ({ id, title: value('比較'), body: value('記録'), color: value('#abcdef'),
    owner: value({ kind: 'project' }), mediaCount: value(0), pin: 'visible' })) };
function run(memory: CaptionWindowMemory, selected: string | null, intent: CaptionWindowIntent, input = source) {
  const plan = planCaptionWindow(input, memory, selected, intent);
  expect(plan.kind).toBe('change'); if (plan.kind !== 'change') throw Error(plan.reason);
  expect(captionWindowPlanIsCurrent(plan, input, memory, selected)).toBe(true); return plan.memory;
}

describe('disconnected comparison window STATE, not a floating renderer', () => {
  it('opens selected records independently and closes only the requested window', () => {
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    memory = run(memory, b, { kind: 'open', captionId: b });
    expect(captionWindowView(source, memory, b).visibleIds).toEqual([a, b]);
    memory = run(memory, b, { kind: 'close', captionId: b });
    expect(captionWindowView(source, memory, b).visibleIds).toEqual([a]);
    memory = run(memory, b, { kind: 'open', captionId: b });
    expect(captionWindowView(source, memory, a).visibleIds).toEqual([a, b]);
    expect(memory.retained).toEqual([a, b]);
    expect(planCaptionWindow(source, memory, a, { kind: 'open', captionId: b }).kind).toBe('blocked');
  });
  it('replaces only the visible active window and copies its frame without changing other windows', () => {
    const c = 'cap_' + '3'.repeat(32), input = { ...source, captions: [...source.captions, { ...source.captions[0]!, id: c }] };
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a }, input);
    memory = run(memory, b, { kind: 'open', captionId: b }, input);
    const rect = { left: 71, top: 53, width: 360, height: 280 };
    memory = run(memory, b, { kind: 'place', captionId: b, rect }, input);
    memory = run(memory, b, { kind: 'front', captionId: a }, input);
    expect(planCaptionWindow(input, memory, c, { kind: 'replace', fromCaptionId: b, captionId: c }).kind).toBe('blocked');
    const activeRect = { left: 20, top: 40, width: 280, height: 200 }, before = memory;
    const plan = planCaptionWindow(input, memory, c, { kind: 'replace', fromCaptionId: a, captionId: c, rect: activeRect });
    expect(captionWindowPlanIsCurrent(plan, input, memory, b)).toBe(false);
    memory = run(memory, c, { kind: 'replace', fromCaptionId: a, captionId: c, rect: activeRect }, input);
    activeRect.left = 999;
    expect(captionWindowView(input, memory, c).visibleIds).toEqual([b, c]);
    expect(memory.placements.find(p => p.captionId === b)).toBe(before.placements.find(p => p.captionId === b));
    expect(memory.placements.find(p => p.captionId === c)?.rect).toEqual({ left: 20, top: 40, width: 280, height: 200 });
    memory = run(memory, b, { kind: 'replace', fromCaptionId: c, captionId: b }, input);
    expect(captionWindowView(input, memory, b).visibleIds).toEqual([c, b]);
    expect(memory.retained).toHaveLength(2); expect(memory.placements.find(p => p.captionId === b)?.rect).toEqual(rect);
    expect(planCaptionWindow(input, memory, c, { kind: 'replace', fromCaptionId: b, captionId: c, rect: {...rect,width:NaN} }).kind).toBe('blocked');
  });
  it('retains multiple exact IDs, deduplicates the selected follower and separates front order from selection', () => {
    let memory = newCaptionWindowMemory(sceneA); const selected = a;
    memory = run(memory, selected, { kind: 'open', captionId: a });
    memory = run(memory, b, { kind: 'open', captionId: b });
    memory = run(memory, b, { kind: 'open', captionId: b });
    expect(captionWindowView(source, memory, selected).visibleIds).toEqual([a, b]);
    memory = run(memory, selected, { kind: 'front', captionId: a });
    expect(captionWindowView(source, memory, selected).visibleIds).toEqual([b, a]);
    expect(selected).toBe(a); expect(memory.retained).toEqual([a, b]);
  });

  it('closing the selected follower does not reopen it on refresh or change selection; explicit open restores it', () => {
    let memory = newCaptionWindowMemory(sceneA); const selected = a;
    expect(captionWindowView(source, memory, selected).visibleIds).toEqual([]);
    memory = run(memory, selected, { kind: 'open', captionId: a });
    memory = run(memory, selected, { kind: 'close', captionId: a });
    expect(captionWindowView(source, memory, selected).visibleIds).toEqual([]);
    expect(captionWindowView(source, memory, selected).visibleIds).toEqual([]);
    memory = run(memory, selected, { kind: 'open', captionId: a });
    expect(captionWindowView(source, memory, selected).visibleIds).toEqual([a]);
    expect(planCaptionWindow(source, memory, selected, { kind: 'open', captionId: b }).kind).toBe('blocked');
  });

  it('keeps shared Caption retention/position independent per Scene, including close and A/B/A', () => {
    const rect = { left: 20, top: 30, width: 280, height: 180 };
    let first = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    first = run(first, a, { kind: 'place', captionId: a, rect });
    const inputB = { ...source, sceneId: sceneB }, second = run(newCaptionWindowMemory(sceneB), a, { kind: 'open', captionId: a }, inputB);
    first = run(first, a, { kind: 'close', captionId: a });
    expect(captionWindowView(inputB, second, a).visibleIds).toEqual([a]);
    expect(first.placements[0]?.rect).toEqual(rect); expect(second.placements).toEqual([]);
    expect(captionWindowView(source, first, a).visibleIds).toEqual([]);
  });

  it('suppresses unavailable memberships without deleting comparison intent; hidden/review pins retain window content', () => {
    const memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    const missing: CaptionListSource = { ...source, kind: 'ready', captions: [] };
    expect(captionWindowView(missing, memory, null)).toMatchObject({ visibleIds: [], suppressedIds: [a] });
    const unavailable: CaptionListSource = { token: 'two', sceneId: sceneA, kind: 'unavailable', reason: '状態を確認' };
    expect(captionWindowView(unavailable, memory, null).visibleIds).toEqual([]); expect(memory.retained).toEqual([a]);
    if (source.kind !== 'ready') return;
    const hidden = { ...source, captions: source.captions.map(item => ({ ...item, pin: 'ownerHidden' as const })) };
    expect(captionWindowView(hidden, memory, null).visibleIds).toEqual([a]);
  });

  it('accepts only complete valid arrangements, preserves all windows on failure and checks stale local selection', () => {
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    memory = run(memory, b, { kind: 'open', captionId: b });
    const rect = { left: 8, top: 8, width: 200, height: 120 };
    expect(planCaptionWindow(source, memory, a, { kind: 'arrange', placements: [{ captionId: a, rect }] }).kind).toBe('blocked');
    expect(planCaptionWindow(source, memory, a, { kind: 'place', captionId: a, rect: { ...rect, width: Infinity } }).kind).toBe('blocked');
    expect(captionWindowView(source, memory, a).visibleIds).toHaveLength(2);
    const plan = planCaptionWindow(source, memory, a, { kind: 'arrange', placements: [
      { captionId: a, rect }, { captionId: b, rect: { ...rect, left: 220 } },
    ] });
    expect(captionWindowPlanIsCurrent(plan, source, memory, b)).toBe(false);
    expect(captionWindowPlanIsCurrent(plan, { ...source, token: 'two' }, memory, a)).toBe(false);
    if (plan.kind !== 'change') throw Error('missing plan');
    memory = plan.memory; rect.left = 999;
    expect(memory.placements[0]?.rect.left).toBe(8); expect(captionWindowView(source, memory, a).visibleIds).toHaveLength(2);
  });
});

describe('window DOM ownership, not rendered GPU acceptance', () => {
  it('keeps both photo pins reachable when opening the second comparison window', () => {
    const controls = createCaptionWindowControls(new RecordedDocument().asDocument(), () => true, () => {});
    const photos: CaptionListSource = { ...source, captions: source.captions.map(item => ({ ...item, mediaCount: value(1) })) };
    const pins = [{ id: a, x: 500, y: 120, visible: true }, { id: b, x: 360, y: 350, visible: true }];
    controls.project({ ready: true, width: 716, height: 735, sourceToken: photos.token, sceneId: sceneA, pins });
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a }, photos);
    controls.render({ source: photos, memory, selectedId: a, moveBlock: null });
    const first = controls.placement(a);
    memory = run(memory, b, { kind: 'open', captionId: b }, photos);
    controls.render({ source: photos, memory, selectedId: b, moveBlock: null });
    expect(controls.placement(a)).toEqual(first);
    expect(pins.map(pin => controls.coversPin(pin))).toEqual([false, false]);
    controls.dispose();
  });
  it('gives two new windows separate reachable positions and ignores parked windows on touch return', () => {
    const document = new RecordedDocument();
    const controls = createCaptionWindowControls(document.asDocument(), () => true, () => {});
    controls.project({ ready: true, width: 960, height: 620, sourceToken: source.token, sceneId: sceneA, pins: [] });
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    controls.render({ source, memory, selectedId: a, moveBlock: null });
    const first = controls.placement(a)!;
    memory = run(memory, b, { kind: 'open', captionId: b });
    controls.render({ source, memory, selectedId: b, moveBlock: null });
    const second = controls.placement(b)!;
    const cards = record(controls.root).children.filter(n => n.className === 'lv-caption-window');
    expect(cards.map(card => [card.dataset.selected, card.dataset.active])).toEqual([['false', 'false'], ['true', 'true']]);
    controls.render({ source, memory, selectedId: a, moveBlock: null });
    expect(cards.map(card => [card.dataset.selected, card.dataset.active])).toEqual([['true', 'false'], ['false', 'true']]);
    expect(controls.placement(a)).toEqual(first);
    expect(first.left + first.width <= second.left || first.top + first.height <= second.top).toBe(true);
    const pin = { x: first.left - 100, y: first.top + 70 };
    const destination = controls.pinDestination(pin)!;
    expect(destination.x + 22 <= first.left || destination.x - 22 >= first.left + first.width ||
      destination.y + 22 <= first.top || destination.y - 22 >= first.top + first.height).toBe(true);
    controls.render({ source, memory, selectedId: b, moveBlock: null, visible: false });
    expect(controls.pinDestination(pin)).toEqual({ x: 24, y: pin.y });
    controls.dispose();
  });
  it('keeps a replaced frame and suspends hidden preview content without losing retained windows', () => {
    const document = new RecordedDocument(), activity: boolean[] = [], disposed: string[] = [];
    const controls = createCaptionWindowControls(document.asDocument(), () => true, () => {}, id => ({
      root: document.asDocument().createElement('section'), render: active => { activity.push(active !== false); }, dispose: () => { disposed.push(id); },
    }));
    controls.project({ ready: true, width: 600, height: 400, sourceToken: source.token, sceneId: sceneA, pins: [] });
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    controls.render({ source, memory, selectedId: a, moveBlock: null });
    const first = record(controls.root).children.find(n => n.className === 'lv-caption-window')!;
    const position = { left: first.style.left, top: first.style.top };
    memory = run(memory, b, { kind: 'replace', fromCaptionId: a, captionId: b, rect: controls.placement(a) }); controls.render({ source, memory, selectedId: b, moveBlock: null });
    const next = record(controls.root).children.find(n => n.className === 'lv-caption-window')!;
    expect({ left: next.style.left, top: next.style.top }).toEqual(position); expect(disposed).toEqual([a]);
    memory = run(memory, b, { kind: 'open', captionId: b });
    controls.render({ source, memory, selectedId: b, moveBlock: null, visible: false });
    expect(record(controls.root).hidden).toBe(true); expect(activity.at(-1)).toBe(false); expect(memory.retained).toEqual([b]);
    controls.render({ source, memory, selectedId: b, moveBlock: null, visible: true });
    expect(record(controls.root).hidden).toBe(false); expect(activity.at(-1)).toBe(true); expect(disposed).toEqual([a]);
    controls.dispose(); expect(disposed).toEqual([a,b]);
  });

  it('skips redundant stationary card style writes when only pins move during camera orbit', () => {
    const document = new RecordedDocument();
    const controls = createCaptionWindowControls(document.asDocument(), () => true, () => {});
    controls.project({ ready: true, width: 900, height: 600, sourceToken: source.token, sceneId: sceneA, pins: [{ id: a, x: 500, y: 200, visible: true }] });
    const memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    controls.render({ source, memory, selectedId: a, moveBlock: null });

    const rootNode = record(controls.root);
    const card = rootNode.children.find(n => n.className === 'lv-caption-window')!;
    const line = rootNode.children.find(n => n.className === 'lv-caption-window-line')!;
    let cardLeftWrites = 0, cardWidthWrites = 0, lineWidthWrites = 0;
    let cardLeft = card.style.left, cardWidth = card.style.width, lineWidth = line.style.width;
    Object.defineProperty(card.style, 'left', {
      get: () => cardLeft,
      set: (v: string) => { cardLeftWrites++; cardLeft = v; },
    });
    Object.defineProperty(card.style, 'width', {
      get: () => cardWidth,
      set: (v: string) => { cardWidthWrites++; cardWidth = v; },
    });
    Object.defineProperty(line.style, 'width', {
      get: () => lineWidth,
      set: (v: string) => { lineWidthWrites++; lineWidth = v; },
    });

    controls.project({ ready: true, width: 900, height: 600, sourceToken: source.token, sceneId: sceneA, pins: [{ id: a, x: 560, y: 260, visible: true }] });
    expect(cardLeftWrites).toBe(0);
    expect(cardWidthWrites).toBe(0);
    expect(lineWidthWrites).toBe(1);
    controls.dispose();
  });

  it('tracks pointer/focus hover on windows, toggles card & line linked-hover, and clears hover on close', () => {
    const onHover = vi.fn();
    const document = new RecordedDocument();
    const controls = createCaptionWindowControls(document.asDocument(), () => true, () => {}, undefined, { onHover });
    controls.project({ ready: true, width: 900, height: 600, sourceToken: source.token, sceneId: sceneA, pins: [{ id: a, x: 500, y: 200, visible: true }] });
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    controls.render({ source, memory, selectedId: a, moveBlock: null });

    const rootNode = record(controls.root);
    const card = rootNode.children.find(n => n.className === 'lv-caption-window')!;
    const line = rootNode.children.find(n => n.className === 'lv-caption-window-line')!;

    card.fire('pointerenter', { pointerType: 'touch' });
    expect(onHover).not.toHaveBeenCalled();

    card.fire('pointerenter', { pointerType: 'mouse' });
    expect(onHover).toHaveBeenLastCalledWith(a);
    card.fire('pointerleave', { pointerType: 'mouse' });
    expect(onHover).toHaveBeenLastCalledWith(null);

    card.fire('focusin', {});
    expect(onHover).toHaveBeenLastCalledWith(a);
    card.fire('focusout', { relatedTarget: null });
    expect(onHover).toHaveBeenLastCalledWith(null);

    controls.setLinkedHover(a);
    expect(card.dataset.linkedHover).toBe('true');
    expect(line.dataset.linkedHover).toBe('true');
    controls.setLinkedHover(null);
    expect(card.dataset.linkedHover).toBeUndefined();
    expect(line.dataset.linkedHover).toBeUndefined();

    // Closing an actively hovered window clears hover notification cleanly.
    card.fire('pointerenter', { pointerType: 'mouse' });
    memory = run(memory, a, { kind: 'close', captionId: a });
    controls.render({ source, memory, selectedId: a, moveBlock: null });
    expect(onHover).toHaveBeenLastCalledWith(null);
    controls.dispose();
  });

  it('avoidStageCameraOverlap keeps clamped windows off camera controls without invalidating narrow stages', () => {
    const unchanged = { left: 16, top: 16, width: 280, height: 200 };
    expect(avoidStageCameraOverlap(unchanged, 720, 335, null, [])).toBe(unchanged);
    expect(avoidStageCameraOverlap(unchanged, 720, 335, { left: 600, top: 8, width: 112, height: 200 }, [])).toBe(unchanged);

    // 720x335 short stage with bottom-right clamped window, viewportTools, and pinTask.
    const cameraBox = { left: 600, top: 8, width: 112, height: 200 };
    const viewportTools = { left: 332, top: 15, width: 240, height: 150 };
    const pinTask = { left: 140, top: 180, width: 440, height: 145 };
    const movedShort = avoidStageCameraOverlap({ left: 440, top: 135, width: 280, height: 200 }, 720, 335, cameraBox, [viewportTools, pinTask]);
    expect(movedShort).toEqual({ left: 0, top: 0, width: 280, height: 200 });

    // Even with only 83px below the camera, preserve readable body height by moving left.
    const movedCompact = avoidStageCameraOverlap(
      { left: 440, top: 95, width: 280, height: 200 },
      720,
      295,
      cameraBox,
      [{ left: 332, top: 12, width: 240, height: 188 }, { left: 140, top: 180, width: 440, height: 105 }],
    );
    expect(movedCompact).toEqual({ left: 0, top: 0, width: 280, height: 200 });

    // Wide 960x500 stage without left obstacles avoids without shrinking height.
    const movedWide = avoidStageCameraOverlap({ left: 664, top: 135, width: 280, height: 200 }, 960, 500, { left: 840, top: 8, width: 112, height: 200 }, []);
    expect(movedWide.height).toBe(200);
    expect(Math.max(0, Math.min(movedWide.left + movedWide.width, 840 + 112) - Math.max(movedWide.left, 840)) *
      Math.max(0, Math.min(movedWide.top + movedWide.height, 8 + 200) - Math.max(movedWide.top, 8))).toBe(0);

    // Tiny 150x120 stage falls back gracefully with valid positive bounds.
    const tiny = avoidStageCameraOverlap({ left: 0, top: 0, width: 150, height: 120 }, 150, 120, { left: 38, top: 8, width: 112, height: 112 }, []);
    expect(tiny.width).toBeGreaterThan(0);
    expect(tiny.height).toBeGreaterThan(0);
  });

  it('prioritizes the front record over the overlap with a rear window during recovery', () => {
    const camera = { left: 602, top: 8, width: 110, height: 204 };
    const tools = [
      { left: 12, top: 255, width: 98, height: 44 },
      { left: 332, top: 12, width: 240, height: 138 },
      { left: 140, top: 158, width: 440, height: 141 },
    ];
    const rear = { left: 36, top: 16, width: 280, height: 200 };
    const rect = avoidStageCameraOverlap({ left: 440, top: 111, width: 280, height: 200 }, 720, 311, camera, tools, [rear]);
    expect(rect).toEqual({ left: 0, top: 0, width: 280, height: 200 });
  });

  it('keeps the front window accessible above another record while retry and position controls are shown', () => {
    const document = new RecordedDocument(), stage = document.createElement('div');
    const node = (left: number, top: number, width: number, height: number) =>
      ({ getBoundingClientRect: () => ({ left, top, width, height }) });
    let panelTop = 150;
    Object.assign(stage, node(0, 0, 720, 311), {
      querySelectorAll: (selector: string) => selector === '.lv-project-camera'
        ? [node(602, 8, 110, 204)] : [node(332, 16, 240, 126), node(140, panelTop, 440, 299 - panelTop)],
    });
    let moved: CaptionWindowMemory | undefined;
    const controls = createCaptionWindowControls(document.asDocument(), plan => {
      if (plan.kind === 'change') moved = plan.memory;
      return true;
    }, () => {});
    stage.append(record(controls.root));
    const preferred = { left: 510, top: 720, width: 280, height: 200 };
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    memory = run(memory, a, { kind: 'place', captionId: a, rect: { ...preferred, left: 36, top: 16 } });
    memory = run(memory, b, { kind: 'open', captionId: b });
    memory = run(memory, b, { kind: 'place', captionId: b, rect: preferred });
    controls.project({ ready: false, width: 720, height: 311, sourceToken: source.token, sceneId: sceneA, pins: [] });
    controls.render({ source, memory, selectedId: a, moveBlock: null });
    const windows = record(controls.root).children.filter(n => n.className === 'lv-caption-window');
    expect(windows).toHaveLength(2);
    const front = windows.find(n => n.dataset.active === 'true')!;
    expect([front.style.left, front.style.top, front.style.height]).toEqual(['0px', '0px', '200px']);
    panelTop = 158;
    controls.invalidateObstacles();
    controls.project({ ready: false, width: 720, height: 311, sourceToken: source.token, sceneId: sceneA, pins: [] });
    expect([front.style.left, front.style.top, front.style.height]).toEqual(['0px', '0px', '154px']);
    front.children[0]!.children[0]!.fire('keydown', { key: 'ArrowRight', preventDefault() {} });
    expect(moved?.placements.find(p => p.captionId === b)?.rect).toEqual({ left: 20, top: 0, width: 280, height: 200 });
    controls.project({ ready: true, width: 720, height: 311, sourceToken: source.token, sceneId: sceneA, pins: [] });
    expect(front.style.height).toBe('200px');
    expect(controls.placement(b)).toEqual(preferred);
    controls.dispose();
  });

  it('avoids mounted stage camera gizmo on short resize without mutating saved placements or querying on every frame', () => {
    const document = new RecordedDocument();
    const stage = document.createElement('div');
    const camera = document.createElement('div');
    camera.className = 'lv-project-camera';
    stage.append(camera);

    let stageWidth = 1200, stageHeight = 700, noticeVisible = false;
    const notice = document.createElement('div');
    notice.className = 'lv-review-render-status';
    Object.assign(notice, { getBoundingClientRect: () => noticeVisible
      ? { left: 332, top: 12, width: 240, height: 188 }
      : { left: 0, top: 0, width: 0, height: 0 } });
    let measureCalls = 0, queryCalls = 0;
    Object.assign(stage, {
      getBoundingClientRect: () => {
        measureCalls++;
        return { left: 0, top: 0, width: stageWidth, height: stageHeight };
      },
      querySelectorAll: (selector: string) => {
        queryCalls++;
        return selector.includes('lv-project-camera') ? [camera] : selector.includes('lv-review-render-status') ? [notice] : [];
      },
    });
    Object.assign(camera, {
      getBoundingClientRect: () => ({ left: stageWidth - 120, top: 8, width: 112, height: 200 }),
    });

    const controls = createCaptionWindowControls(document.asDocument(), () => true, () => {});
    stage.append(record(controls.root));
    controls.project({ ready: true, width: 1200, height: 700, sourceToken: source.token, sceneId: sceneA, pins: [] });
    let memory = run(newCaptionWindowMemory(sceneA), a, { kind: 'open', captionId: a });
    const preferred = { left: 880, top: 450, width: 280, height: 200 };
    memory = run(memory, a, { kind: 'place', captionId: a, rect: preferred });
    let placementReads = 0;
    const tracked = { ...memory, get placements() { placementReads++; return memory.placements; } };
    controls.render({ source, memory: tracked, selectedId: a, moveBlock: null });

    const card = record(controls.root).children.find(n => n.className === 'lv-caption-window')!;
    expect([card.style.left, card.style.top, card.style.height]).toEqual(['880px', '450px', '200px']);

    // Shrink to 720x335: with empty left stage, shifts left of top-right camera (x <= 592) preserving full 200px height while memory stays intact.
    stageWidth = 720; stageHeight = 335;
    controls.project({ ready: true, width: 720, height: 335, sourceToken: source.token, sceneId: sceneA, pins: [] });
    expect([card.style.left, card.style.top, card.style.height]).toEqual(['312px', '135px', '200px']);
    expect(controls.placement(a)).toEqual(preferred);
    expect(memory.placements[0]?.rect).toEqual(preferred);

    // Subsequent per-frame project() calls at the same 720x335 extent perform 0 extra stage measurements.
    const baselineMeasure = measureCalls, baselineQuery = queryCalls, baselineReads = placementReads;
    expect(baselineReads).toBeGreaterThan(0);
    controls.project({ ready: true, width: 720, height: 335, sourceToken: source.token, sceneId: sceneA, pins: [{ id: a, x: 100, y: 120, visible: true }] });
    controls.project({ ready: true, width: 720, height: 335, sourceToken: source.token, sceneId: sceneA, pins: [{ id: a, x: 140, y: 150, visible: true }] });
    expect(measureCalls).toBe(baselineMeasure);
    expect(queryCalls).toBe(baselineQuery);
    expect(placementReads).toBe(baselineReads);

    // A late error panel changes obstacles without another content render or resize.
    noticeVisible = true;
    controls.invalidateObstacles();
    controls.project({ ready: false, width: 720, height: 335, sourceToken: source.token, sceneId: sceneA, pins: [] });
    expect([card.style.left, card.style.top, card.style.height]).toEqual(['0px', '135px', '200px']);
    expect(controls.placement(a)).toEqual(preferred);
    const refreshedMeasure = measureCalls, refreshedQuery = queryCalls;
    expect(refreshedMeasure).toBeGreaterThan(baselineMeasure);
    controls.project({ ready: true, width: 720, height: 335, sourceToken: source.token, sceneId: sceneA, pins: [{ id: a, x: 110, y: 125, visible: true }] });
    expect(measureCalls).toBe(refreshedMeasure);
    expect(queryCalls).toBe(refreshedQuery);

    // Restore 1200x700: card returns cleanly to its preferred placement.
    stageWidth = 1200; stageHeight = 700;
    controls.project({ ready: true, width: 1200, height: 700, sourceToken: source.token, sceneId: sceneA, pins: [] });
    expect([card.style.left, card.style.top, card.style.height]).toEqual(['880px', '450px', '200px']);
    controls.dispose();
  });
});
