import { describe, expect, it, vi } from 'vitest';
import { createWorkspaceMarkers, type WorkspaceMarkerPin } from '../../src/ui/projectScene/projectWorkspaceMarkers';
import { RecordedDocument, record } from './domRecorder';

function setupMarkers(overrides: Partial<{
  mobile: boolean;
  onHover: (id: string | null) => void;
  navigateCamera: (event: unknown) => boolean;
}> = {}) {
  const doc = new RecordedDocument();
  const pressedPointers = new Set<number>();
  let pins: WorkspaceMarkerPin[] = [
    { id: 'cap_a', x: 120, y: 180, visible: true, color: '#ff0000', scale: 1, status: 'normal' },
    { id: 'cap_b', x: 240, y: 30, visible: true, color: '#0055ff', scale: 1.25, status: 'needsReview', notice: 'モデル非表示' },
  ];
  const onSelect = vi.fn();
  const navigateCamera = vi.fn(overrides.navigateCamera ?? (() => true));
  const markers = createWorkspaceMarkers(doc.asDocument(), {
    pressedPointers,
    getToken: () => 'tok-1',
    getInstalledToken: () => 'tok-1',
    getSceneId: () => 'scn-1',
    getViewportStatus: () => ({ ready: true, cameraReady: true, dragging: false }),
    readPins: () => pins,
    isDisposed: () => false,
    isChoosing: () => false,
    isMarkerActivateBlocked: () => false,
    isNavigationBlocked: () => false,
    isDragBlocked: () => false,
    invalidateGesture: () => {},
    reservePointer: () => {},
    canNavigateCamera: () => true,
    navigateCamera,
    onSelect,
    onHover: overrides.onHover,
  });
  const syncAll = (nextPins = pins, selectedId: string | null = 'cap_a') => {
    pins = nextPins;
    markers.sync({
      sceneId: 'scn-1',
      token: 'tok-1',
      ready: true,
      selectedId,
      pins,
      previewPinScale: null,
      captionName: id => (id === 'cap_a' ? '点検箇所A' : id === 'cap_b' ? '確認点B' : undefined),
      isAssetPin: () => false,
    });
  };
  return { doc, markers, root: record(markers.root), syncAll, onSelect, navigateCamera, pressedPointers };
}

describe('createWorkspaceMarkers', () => {
  it('skips redundant DOM attribute and style writes on identical sync and projectFrame updates', () => {
    const { markers, root, syncAll } = setupMarkers();
    syncAll();

    const first = root.children.find(c => c.className === 'lv-project-marker' && c.dataset.captionId === 'cap_a')!;
    let leftWrites = 0, topWrites = 0, attrWrites = 0;
    let leftVal = first.style.left, topVal = first.style.top;
    Object.defineProperty(first.style, 'left', {
      get: () => leftVal,
      set: (v: string) => { leftWrites++; leftVal = v; },
    });
    Object.defineProperty(first.style, 'top', {
      get: () => topVal,
      set: (v: string) => { topWrites++; topVal = v; },
    });
    const origSetAttr = first.setAttribute.bind(first);
    first.setAttribute = (k: string, v: string) => { attrWrites++; origSetAttr(k, v); };

    syncAll();
    expect(leftWrites).toBe(0);
    expect(topWrites).toBe(0);
    expect(attrWrites).toBe(0);

    const unchangedFrame = markers.projectFrame('scn-1', 'cap_a', [
      { id: 'cap_a', x: 120, y: 180, visible: true },
      { id: 'cap_b', x: 240, y: 30, visible: true },
    ]);
    expect(unchangedFrame.ok).toBe(true);
    expect(leftWrites).toBe(0);
    expect(topWrites).toBe(0);

    const movedFrame = markers.projectFrame('scn-1', 'cap_a', [
      { id: 'cap_a', x: 145, y: 195, visible: true },
      { id: 'cap_b', x: 240, y: 30, visible: true },
    ]);
    expect(movedFrame.ok).toBe(true);
    expect(leftWrites).toBe(1);
    expect(topWrites).toBe(1);
    expect(first.style.left).toBe('145px');
    expect(first.style.top).toBe('195px');
    markers.dispose();
  });

  it('keeps linked hover and keyboard focus without adding titles at the pin roots', () => {
    const onHover = vi.fn();
    const doc = new RecordedDocument();
    const pressedPointers = new Set<number>();
    const navigateCamera = vi.fn(() => true);
    const pins: WorkspaceMarkerPin[] = [
      { id: 'cap_a', x: 120, y: 180, visible: true, color: '#ff0000', scale: 1, status: 'normal' },
      { id: 'cap_b', x: 240, y: 30, visible: true, color: '#0055ff', scale: 1.25, status: 'needsReview', notice: 'モデル非表示' },
    ];
    const markers = createWorkspaceMarkers(doc.asDocument(), {
      pressedPointers,
      getToken: () => 'tok-1',
      getInstalledToken: () => 'tok-1',
      getSceneId: () => 'scn-1',
      getViewportStatus: () => ({ ready: true, cameraReady: true, dragging: false }),
      readPins: () => pins,
      isDisposed: () => false,
      isChoosing: () => false,
      isMarkerActivateBlocked: () => false,
      isNavigationBlocked: () => false,
      isDragBlocked: () => false,
      invalidateGesture: () => {},
      reservePointer: () => {},
      canNavigateCamera: () => true,
      navigateCamera,
      onSelect: vi.fn(),
      onHover,
    });
    markers.sync({
      sceneId: 'scn-1',
      token: 'tok-1',
      ready: true,
      selectedId: 'cap_a',
      pins,
      previewPinScale: null,
      captionName: id => (id === 'cap_a' ? '点検箇所A' : '確認点B'),
      isAssetPin: () => false,
    });

    const root = record(markers.root);
    const pinA = root.children.find(c => c.dataset.captionId === 'cap_a')!;
    const pinB = root.children.find(c => c.dataset.captionId === 'cap_b')!;
    expect(root.children.every(c => c.className === 'lv-project-marker')).toBe(true);

    expect(pinB.getAttribute('data-review')).toBe('true');
    expect(pinB.getAttribute('aria-description')).toBe('モデル非表示');
    expect(pinB.title).toBe('確認点B（モデル非表示）');

    pinB.fire('pointerenter', { pointerType: 'touch' });
    expect(onHover).not.toHaveBeenCalled();

    pinB.fire('pointerenter', { pointerType: 'mouse' });
    expect(onHover).toHaveBeenLastCalledWith('cap_b');

    markers.setLinkedHover('cap_b');
    expect(pinB.dataset.linkedHover).toBe('true');
    expect(pinB.style.zIndex).toBe('4');

    markers.setLinkedHover('cap_a');
    expect(pinB.dataset.linkedHover).toBeUndefined();
    expect(pinB.style.zIndex).toBe('1');
    expect(pinA.dataset.linkedHover).toBe('true');
    expect(pinA.style.zIndex).toBe('4');

    // Pin drag still navigates the camera without opening another record.
    pinA.fire('pointerdown', { pointerType: 'mouse', isPrimary: true, button: 0, pointerId: 1, clientX: 100, clientY: 100, buttons: 1 });
    pinA.fire('pointermove', { pointerType: 'mouse', isPrimary: true, pointerId: 1, clientX: 112, clientY: 104, buttons: 1, preventDefault() {} });
    expect(navigateCamera).toHaveBeenCalled();
    pinA.fire('pointerup', { pointerType: 'mouse', pointerId: 1 });

    pinB.fire('pointerleave', { pointerType: 'mouse' });
    pinA.fire('focus');
    expect(onHover).toHaveBeenLastCalledWith('cap_a');
    pinA.fire('pointerleave', { pointerType: 'mouse' });
    expect(onHover).toHaveBeenLastCalledWith('cap_a');
    pinA.fire('blur');
    expect(onHover).toHaveBeenLastCalledWith(null);
    markers.setLinkedHover(null);
    expect(pinA.dataset.linkedHover).toBeUndefined();
    expect(root.children.every(c => c.className === 'lv-project-marker')).toBe(true);
    markers.dispose();
  });

  it('applies pin scale and color custom properties when setProperty becomes available after marker creation', () => {
    const { doc, markers, syncAll } = setupMarkers();
    syncAll();

    const root = record(markers.root);
    const pinA = root.children.find(c => c.dataset.captionId === 'cap_a')!;
    const setPropertySpy = vi.fn((key: string, value: string) => {
      pinA.style[key] = value;
    });
    Object.defineProperty(pinA.style, 'setProperty', { configurable: true, value: setPropertySpy });

    syncAll();
    expect(pinA.style['--lv-pin-color']).toBe('#ff0000');
    expect(pinA.style['--lv-pin-scale']).toBe('1');
    expect(setPropertySpy).toHaveBeenCalledTimes(2);

    syncAll();
    expect(setPropertySpy).toHaveBeenCalledTimes(2);
    expect(doc.asDocument()).toBeTruthy();
    markers.dispose();
  });
});
