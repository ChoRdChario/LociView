import type { WindowProjection } from './captionWindowControls';
import type { CaptionListItem } from './captionListState';

export function mobilePinIssue(pin: CaptionListItem['pin']): string | undefined {
  switch (pin) {
    case 'unplaced': return 'ピンは未配置です。';
    case 'ownerMissing': return '対応モデルがありません。';
    case 'ownerHidden': return 'モデルは非表示です。';
    case 'unavailable': return 'ピンを表示できません。';
    default: return undefined;
  }
}

export interface MobilePinCalloutContent {
  readonly id: string;
  readonly title: string;
  readonly body: string;
  readonly sceneId: string;
  readonly sourceToken: string;
  readonly warning?: string;
  readonly pinIssue?: string;
  readonly filtered?: boolean;
  readonly locateAvailable?: boolean;
  readonly mediaCount?: number;
}

type PinGallery = { root: HTMLElement; render(active: boolean): void; dispose(): void };

export function createMobilePinCallout(document: Document, openDetail: () => void, close: () => void, locate: () => void,
  galleryFor?: (captionId: string) => PinGallery) {
  let gallery: PinGallery | undefined;
  const root = document.createElement('div');
  root.className = 'lv-mobile-pin-callout';
  root.hidden = true;
  const line = document.createElement('div');
  line.className = 'lv-caption-window-line';
  line.setAttribute('aria-hidden', 'true');
  const card = document.createElement('section');
  card.className = 'lv-mobile-pin-card';
  card.setAttribute('aria-label', '選んだピンの記録');
  const header = document.createElement('header');
  const title = document.createElement('h3');
  title.tabIndex = -1;
  const mediaBadge = document.createElement('span');
  mediaBadge.className = 'lv-mobile-pin-media';
  mediaBadge.hidden = true;
  const dismiss = document.createElement('button');
  dismiss.type = 'button';
  dismiss.textContent = '×';
  dismiss.setAttribute('aria-label', '記録の窓を閉じる');
  const reading = document.createElement('div');
  reading.className = 'lv-mobile-pin-reading';
  const body = document.createElement('p');
  body.setAttribute('role', 'region');
  body.setAttribute('aria-label', '記録の本文');
  const scrollTrack = document.createElement('span');
  scrollTrack.className = 'lv-mobile-pin-scrollbar';
  scrollTrack.setAttribute('aria-hidden', 'true');
  scrollTrack.hidden = true;
  const scrollThumb = document.createElement('span');
  scrollTrack.append(scrollThumb);
  reading.append(body, scrollTrack);
  const status = document.createElement('p');
  status.className = 'lv-mobile-pin-status';
  const actions = document.createElement('div');
  actions.className = 'lv-mobile-pin-actions';
  const showPin = document.createElement('button');
  showPin.type = 'button';
  showPin.textContent = '位置を表示';
  const detail = document.createElement('button');
  detail.type = 'button';
  detail.textContent = '記録を開く';
  const arrow = document.createElement('span');
  arrow.textContent = '›';
  arrow.setAttribute('aria-hidden', 'true');
  detail.append(arrow);
  header.append(title, mediaBadge, dismiss);
  actions.append(showPin, detail);
  card.append(header, status, reading, actions);
  root.append(line, card);
  dismiss.addEventListener('click', close);
  detail.addEventListener('click', openDetail);
  showPin.addEventListener('click', locate);
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing) { event.preventDefault(); event.stopPropagation(); close(); }
  });
  let content: MobilePinCalloutContent | null = null;
  let projection: WindowProjection | null = null;
  let visible = false;
  let focusPending = false;
  let placementKey = '', corner = -1;
  let readingKey = '', scrollLayoutKey = '';
  let layoutRevision = 0, cachedOccupiedKey = '';
  let cachedOccupied: { left: number; top: number; right: number; bottom: number }[] = [];
  let cardLeft = '', cardTop = '', cardWidth = '', cardHeight = '';
  let lineHidden: boolean | undefined, lineLeft = '', lineTop = '', lineWidth = '', lineTransform = '';
  let scrollFrame: number | undefined;

  function updateScrollCue() {
    const overflow = !root.hidden && body.clientHeight > 0 && body.scrollHeight > body.clientHeight + 1;
    scrollTrack.hidden = !overflow;
    body.tabIndex = overflow ? 0 : -1;
    if (!overflow) return;
    const trackHeight = scrollTrack.clientHeight;
    const thumbHeight = Math.min(trackHeight, Math.max(18, trackHeight * body.clientHeight / body.scrollHeight));
    const range = body.scrollHeight - body.clientHeight;
    const progress = Math.max(0, Math.min(1, body.scrollTop / range));
    scrollThumb.style.height = `${thumbHeight}px`;
    scrollThumb.style.transform = `translateY(${(trackHeight - thumbHeight) * progress}px)`;
  }
  function scheduleScrollCue() {
    if (scrollFrame !== undefined) return;
    const view = document.defaultView;
    if (!view?.requestAnimationFrame) { updateScrollCue(); return; }
    scrollFrame = view.requestAnimationFrame(() => { scrollFrame = undefined; updateScrollCue(); });
  }
  body.addEventListener('scroll', updateScrollCue, { passive: true });

  function paint() {
    const width = projection?.width ?? 0, height = projection?.height ?? 0;
    const current = !!(projection?.ready && content && projection.sceneId === content.sceneId && projection.sourceToken === content.sourceToken);
    const pin = current ? projection!.pins.find(item => item.id === content?.id && item.visible && Number.isFinite(item.x) && Number.isFinite(item.y)) : null;
    root.hidden = !visible || !content || width < 180 || height < 160;
    if (root.hidden || !content) { scrollLayoutKey = ''; scrollTrack.hidden = true; return; }
    const nextStatus = [content.warning, pin ? '' : content.pinIssue || (content.filtered ? 'ピンは色の絞り込みで非表示です。' : current ? 'ピンは画面外です。' : '3Dを準備しています。')].filter(Boolean).join(' ');
    if (status.textContent !== nextStatus) status.textContent = nextStatus;
    status.hidden = !status.textContent;
    showPin.hidden = !current || !!pin || !!content.filtered || !!content.pinIssue;
    showPin.disabled = !content.locateAvailable;
    const hasStatus = !pin || !!content.warning;
    const short = height < 360 && !hasStatus;
    const boxWidth = Math.min(gallery ? 232 : 200, width - 24, width >= 400 && height < 360 ? width / 2 - 36 : width);
    const boxHeight = Math.min(height - 24, short ? Math.max(100, Math.min(136, height / 2 - 36)) :
      Math.max(hasStatus ? 136 : 112, gallery ? (hasStatus ? 204 : 160) : content.body.trim() ? 156 : 112));
    if (card.dataset.short !== String(short)) card.dataset.short = String(short);
    const margin = 12;
    const candidates = [
      { left: margin, top: margin }, { left: width - boxWidth - margin, top: margin },
      { left: margin, top: height - boxHeight - margin },
      { left: width - boxWidth - margin, top: height - boxHeight - margin },
    ];
    const distance = (position: typeof candidates[number]) => {
      if (!pin) return 0;
      const x = Math.max(position.left, Math.min(pin.x, position.left + boxWidth));
      const y = Math.max(position.top, Math.min(pin.y, position.top + boxHeight));
      return Math.hypot(pin.x - x, pin.y - y);
    };
    const occupiedKey = `${width}:${height}:${layoutRevision}`;
    if (occupiedKey !== cachedOccupiedKey) {
      const parent = root.parentElement, stage = parent?.getBoundingClientRect();
      if (stage && parent && stage.width > 0 && stage.height > 0) {
        cachedOccupiedKey = occupiedKey;
        cachedOccupied = [...parent.querySelectorAll('.lv-project-camera, .lv-stage-search, .lv-review-render-status, .lv-project-viewport-tools')]
          .filter(node => node.getClientRects().length).map(node => {
            const rect = node.getBoundingClientRect();
            return { left: rect.left - stage.left, top: rect.top - stage.top, right: rect.right - stage.left, bottom: rect.bottom - stage.top };
          });
      } else {
        cachedOccupiedKey = '';
        cachedOccupied = [];
      }
    }
    const occupied = cachedOccupied;
    const covered = (position: typeof candidates[number]) =>
      occupied.reduce((sum, rect) => sum + Math.max(0, Math.min(position.left + boxWidth, rect.right) - Math.max(position.left, rect.left)) *
        Math.max(0, Math.min(position.top + boxHeight, rect.bottom) - Math.max(position.top, rect.top)), 0);
    const score = (position: typeof candidates[number]) => (pin && distance(position) < 24 ? 1e6 : 0) + covered(position) * 10 - distance(position);
    const key = `${content.sceneId}:${content.id}`;
    if (placementKey !== key) { placementKey = key; corner = -1; }
    const best = candidates.reduce((index, candidate, i) => score(candidate) < score(candidates[index]!) ? i : index, 0);
    // Keep the reading place steady while the camera moves; relocate only when it covers a pin or a control.
    if (corner < 0 || pin && distance(candidates[corner]!) < 24 ||
        covered(candidates[corner]!) > covered(candidates[best]!) + 64) corner = best;
    const position = candidates[corner]!;
    const x = pin ? Math.max(position.left, Math.min(pin.x, position.left + boxWidth)) : 0;
    const y = pin ? Math.max(position.top, Math.min(pin.y, position.top + boxHeight)) : 0;
    const length = pin ? Math.hypot(pin.x - x, pin.y - y) : 0;
    const nextCardLeft = `${position.left}px`, nextCardTop = `${position.top}px`;
    const nextCardWidth = `${boxWidth}px`, nextCardHeight = `${boxHeight}px`;
    if (cardLeft !== nextCardLeft) { cardLeft = nextCardLeft; card.style.left = nextCardLeft; }
    if (cardTop !== nextCardTop) { cardTop = nextCardTop; card.style.top = nextCardTop; }
    if (cardWidth !== nextCardWidth) { cardWidth = nextCardWidth; card.style.width = nextCardWidth; }
    if (cardHeight !== nextCardHeight) { cardHeight = nextCardHeight; card.style.height = nextCardHeight; }
    const layoutKey = `${boxWidth}:${boxHeight}:${nextStatus}`;
    if (layoutKey !== scrollLayoutKey) { scrollLayoutKey = layoutKey; scheduleScrollCue(); }
    const nextLineHidden = length < 1;
    if (lineHidden !== nextLineHidden) { lineHidden = nextLineHidden; line.hidden = nextLineHidden; }
    if (pin && !nextLineHidden) {
      const nextLineLeft = `${x}px`, nextLineTop = `${y}px`, nextLineWidth = `${length}px`;
      const nextLineTransform = `rotate(${Math.atan2(pin.y - y, pin.x - x)}rad)`;
      if (lineLeft !== nextLineLeft) { lineLeft = nextLineLeft; line.style.left = nextLineLeft; }
      if (lineTop !== nextLineTop) { lineTop = nextLineTop; line.style.top = nextLineTop; }
      if (lineWidth !== nextLineWidth) { lineWidth = nextLineWidth; line.style.width = nextLineWidth; }
      if (lineTransform !== nextLineTransform) { lineTransform = nextLineTransform; line.style.transform = nextLineTransform; }
    }
    if (focusPending) { focusPending = false; title.focus({ preventScroll: true }); }
  }

  return { root,
    render(next: MobilePinCalloutContent | null, show: boolean) {
      layoutRevision++;
      content = next;
      visible = show;
      if (!next) focusPending = false;
      const nextReadingKey = next ? `${next.sceneId}:${next.id}` : '';
      if (title.textContent !== next?.title) title.textContent = next?.title ?? '';
      const count = typeof next?.mediaCount === 'number' && Number.isFinite(next.mediaCount) && next.mediaCount > 0 ? Math.floor(next.mediaCount) : 0;
      if (gallery && (!show || !count || nextReadingKey !== readingKey)) { gallery.dispose(); gallery = undefined; }
      if (nextReadingKey !== readingKey) { readingKey = nextReadingKey; body.scrollTop = 0; }
      if (show && next && count && galleryFor && !gallery) {
        gallery = galleryFor(next.id);
        gallery.root.className += ' lv-pin-photos';
        reading.append(gallery.root);
      }
      gallery?.render(true);
      mediaBadge.hidden = count === 0;
      if (count > 0) {
        mediaBadge.textContent = `添付 ${count}`;
        mediaBadge.setAttribute('aria-label', `添付メディア ${count}件`);
      } else {
        mediaBadge.textContent = '';
        mediaBadge.removeAttribute('aria-label');
      }
      if (body.textContent !== next?.body) { body.textContent = next?.body ?? ''; scheduleScrollCue(); }
      paint();
    },
    invalidateObstacles() { cachedOccupiedKey = ''; },
    project(next: WindowProjection) { projection = next; paint(); },
    focus() { if (!root.hidden) title.focus({ preventScroll: true }); else focusPending = true; },
    dispose() { gallery?.dispose(); if (scrollFrame !== undefined) document.defaultView?.cancelAnimationFrame(scrollFrame); root.remove(); },
  };
}
