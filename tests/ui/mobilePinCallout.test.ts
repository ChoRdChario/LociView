import { describe, expect, it } from 'vitest';
import { createMobilePinCallout, type MobilePinCalloutContent } from '../../src/ui/projectScene/mobilePinCallout';
import { RecordedDocument, record, type RecordedNode } from './domRecorder';

const content = (mediaCount?: number): MobilePinCalloutContent => ({
  id: 'caption-1', title: '天蓋の記録', body: '本文', sceneId: 'scene-1', sourceToken: 'token-1',
  ...(mediaCount === undefined ? {} : { mediaCount }),
});
function fixture() {
  const document = new RecordedDocument();
  const callout = createMobilePinCallout(document.asDocument(), () => undefined, () => undefined, () => undefined);
  const root = record(callout.root);
  const find = (node: RecordedNode, predicate: (candidate: RecordedNode) => boolean): RecordedNode | undefined =>
    predicate(node) ? node : node.children.map(child => find(child, predicate)).find(Boolean);
  const header = find(root, node => node.tag === 'header')!;
  const badge = find(root, node => node.className === 'lv-mobile-pin-media')!;
  const detail = find(root, node => node.tag === 'button' && node.textContent.startsWith('記録を開く'))
    ?? find(root, node => node.tag === 'button' && node.children.some(child => child.textContent === '›'))!;
  return { callout, header, badge, detail };
}

describe('mobile pin callout attachment cue', () => {
  it('avoids a late error panel without remeasuring on subsequent camera frames', () => {
    const document = new RecordedDocument(), stage = document.createElement('div'), notice = document.createElement('div');
    let visible = false, measures = 0;
    Object.assign(stage, {
      getBoundingClientRect: () => { measures++; return { left: 0, top: 0, width: 390, height: 600 }; },
      querySelectorAll: () => [notice],
    });
    Object.assign(notice, { getClientRects: () => visible ? [{}] : [],
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 260, bottom: 220 }) });
    const callout = createMobilePinCallout(document.asDocument(), () => {}, () => {}, () => {});
    stage.append(record(callout.root));
    const frame = { ready: true, width: 390, height: 600, sourceToken: 'token-1', sceneId: 'scene-1',
      pins: [{ id: 'caption-1', x: 300, y: 500, visible: true }] };
    callout.render(content(1), true); callout.project(frame);
    const card = record(callout.root).children.find(node => node.tag === 'section')!;
    expect([card.style.left, card.style.top]).toEqual(['12px', '12px']);
    const before = measures;
    visible = true; callout.invalidateObstacles(); callout.project(frame);
    expect([card.style.left, card.style.top]).toEqual(['12px', '432px']);
    expect(measures).toBeGreaterThan(before);
    const refreshed = measures;
    callout.project({ ...frame, pins: [{ ...frame.pins[0]!, x: 310, y: 510 }] });
    expect(measures).toBe(refreshed);
    expect([card.style.left, card.style.top]).toEqual(['12px', '432px']);
    callout.dispose();
  });
  it('shows a quiet attachment count in the header without renaming the detail action', () => {
    const f = fixture();
    expect(f.badge.hidden).toBe(true);
    f.callout.render(content(2), true);
    expect(f.badge.hidden).toBe(false);
    expect(f.badge.textContent).toBe('添付 2');
    expect(f.badge.getAttribute('aria-label')).toBe('添付メディア 2件');
    expect(f.header.children.map(node => node.tag)).toEqual(['h3', 'span', 'button']);
    expect(f.detail.textContent).toBe('記録を開く');
  });
  it('hides the cue when there is no usable attachment count', () => {
    const f = fixture();
    f.callout.render(content(3), true);
    for (const value of [0, undefined, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      f.callout.render(content(value as number | undefined), true);
      expect(f.badge.hidden).toBe(true);
      expect(f.badge.textContent).toBe('');
      expect(f.badge.getAttribute('aria-label')).toBeNull();
    }
    f.callout.render(content(1.9), true);
    expect(f.badge.textContent).toBe('添付 1');
    f.callout.render(null, true);
    expect(f.badge.hidden).toBe(true);
  });
});
