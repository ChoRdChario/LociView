// Drive the actual controls. No access to a Session, package internals or storage.
import { compositionModes } from './diagnostics.js?v=__CHECK_VERSION__';
const app = document.getElementById('app');
const shown = selector => [...app.querySelectorAll(selector)].filter(el => el.getClientRects().length && el.offsetWidth);
const button = text => shown('button').find(el => !el.disabled && (el.getAttribute('aria-label') || el.textContent.trim()) === text);
const pins = () => shown('.lv-project-stage button[data-caption-id]').filter(el => !el.disabled);
const active = id => pins().find(pin => pin.dataset.captionId === id && pin.getAttribute('aria-pressed') === 'true');
const stageCanvas = () => shown('canvas[aria-label="3Dモデルの表示"]')[0];
const interactive = (canvas = stageCanvas()) => canvas?.getAttribute('aria-busy') === 'false';
const ready = (canvas = stageCanvas()) => interactive(canvas) && canvas.dataset.textureDetail !== 'pending';
function noteComposition(renderNote, canvas) {
  const mode = canvas?.dataset.compositionMode;
  if (compositionModes.has(mode)) renderNote(mode);
}
function noteReturn(note, offset) {
  const state = stageCanvas()?.dataset.recordView;
  if (!state) return;
  const code = ['kept', 'overview', 'budget', 'busy'].indexOf(state);
  note(offset + (code < 0 ? 4 : code));
}
const modelFailed = () => app.querySelector('.lv-validation-content > button:not([hidden])')?.textContent === 'モデルを再読み込み';
const body = () => shown('.lv-caption-detail textarea').find(el => !el.disabled && !el.readOnly);
const saveState = () => app.querySelector('.lv-caption-detail [data-save-state]')?.dataset.saveState;
const caption = () => shown('.lv-mobile-pin-card h3, .lv-caption-window[data-active="true"] .lv-caption-window-title')[0];
const project = () => new URL(location.href).searchParams.get('run');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const photoButton = () => shown('.lv-caption-window[data-active="true"] .lv-media-thumbnails button, .lv-caption-detail .lv-media-thumbnails button')
  .find(el => !el.disabled && el.textContent === '画像を表示' && el.hasAttribute('aria-describedby'));
const stage = (note) => {
  const view = button('3D');
  if (!view) return;
  if (view.getAttribute('aria-pressed') === 'true') note?.(1);
  else { note?.(0); view.click(); }
};
let cancelled = false;
export function cancelExercise() { cancelled = true; }

async function until(lookup, limit = 30000, onTimeout = () => 'timeout') {
  const start = performance.now();
  do {
    if (cancelled || document.hidden) throw Error('hidden');
    const result = lookup();
    if (result) return result;
    if (button('読み込みを再試行') || button('以前のプロジェクトを開く') && !app.querySelector('.lv-validation-home'))
      throw Error('storage');
    await delay(60);
  } while (performance.now() - start < limit);
  throw Error(onTimeout());
}

// The viewport can stop being busy after a failed model load. Its notice can
// contain a filename, so only pass fixed reason codes to the persisted report.
const smoothSignals = [
  ['この環境では滑らかな透過を表示できません。', 'unsupported'],
  ['透過表示の領域を準備できません。', 'targetFailed'],
  ['透過表示の色の精度を確認できません。', 'precision'],
  ['透過表示の重なりを確認できません。', 'blend'],
  ['透過表示の前後関係を確認できません。', 'depth'],
  ['滑らかな透過の描画を確認できません。', 'smoothDraw'],
];
function inspectStage(renderNote) {
  const tools = app.querySelector('.lv-project-viewport-tools');
  const status = tools?.querySelector('.lv-project-viewport-status:not([hidden])')?.textContent ?? '';
  const retry = tools?.querySelector('button:not([hidden])')?.textContent === '3D表示を再試行';
  if (retry) renderNote('retry');
  if (modelFailed()) throw Error('model');
  if (status.includes('この端末ではモデルの原寸テクスチャを表示できません。')) throw Error('textureSize');
  if (status.includes('表示に必要な資源を準備できません。')) throw Error('resources');
  if (status.includes('JPEGの画像を表示できません。')) throw Error('jpeg');
  if (status.includes('PNGの画像を表示できません。')) throw Error('png');
  if (status.includes('モデルのテクスチャを表示できません。')) throw Error('texture');
  const canvas = stageCanvas();
  const limited = canvas?.dataset.textureDetail === 'limited';
  if (limited) renderNote('limited_' + canvas.dataset.textureDetailFailure);
  if (!retry) return limited ? 'limited' : undefined;
  const detail = tools.querySelector('.lv-failure-details:not([hidden]) pre')?.textContent ?? '';
  if (status.includes('描画環境の復旧') || status.includes('描画環境が復旧')) throw Error('contextLost');
  if (detail.includes('Error creating WebGL')) throw Error('webgl');
  if (status.includes('画像を転送できません。')) {
    renderNote('transfer');
    throw Error('transfer');
  }
  if (detail || status.startsWith('3D表示を停止しました。') || status.startsWith('3Dを表示できません。')) {
    renderNote('stopped');
    throw Error('renderStopped');
  }
  if (!status.includes('透過の面は非表示です。')) return limited ? 'limited' : 'partial';
  renderNote('smooth');
  const signal = smoothSignals.find(([message]) => status.startsWith(message));
  if (signal) renderNote(signal[1]);
  return 'smooth';
}

async function waitForPins(id, note, renderNote, mode = 'first') {
  let waiting = 'stageHidden';
  let idleRetry = false;
  await until(() => {
    if (mode === 'return' && app.querySelector('dialog[open]')) { waiting = 'photoOpen'; return false; }
    const canvas = stageCanvas();
    if (canvas) note?.(2);
    if (canvas?.getAttribute('aria-busy') === 'true') note?.(3);
    const warning = inspectStage(renderNote);
    const idle = interactive(canvas);
    const target = idle && (mode === 'first' ? pins().length :
      mode === 'reopen' ? pins().some(pin => pin.dataset.captionId === id) : active(id));
    if (warning && idle) {
      renderNote('idle');
      if (target) renderNote('target');
      if (!ready(canvas)) renderNote('detail');
    }
    // Wait for one more poll if the idle flag changed before the pin layer.
    // A real loading phase can still finish while a different model has failed.
    const blocked = !!warning && ready(canvas) && !target;
    if (blocked && idleRetry) throw Error('retryNoPin');
    idleRetry = blocked;
    if (target) {
      note?.(7);
      if (mode === 'return') noteReturn(note, 8);
      if (mode === 'camera' || ready(canvas)) {
        if (mode !== 'camera') noteComposition(renderNote, canvas);
        if (warning) renderNote('partial', warning);
        note?.(4); note?.(5);
        return true;
      }
    }
    if (!canvas) waiting = 'stageHidden';
    else if (!ready(canvas)) waiting = 'stageBusy';
    else if (warning) waiting = 'render';
    else if (app.querySelector('.lv-project-viewport-status:not([hidden])')) waiting = 'stageNotice';
    else waiting = id ? 'pinReturn' : 'pins';
    return false;
  }, 120000, () => waiting);
}

// Details can contain project data. Match known conditions locally and keep
// only the fixed reason, never the application's text or the selected name.
function backupFailure(status, fallback, report) {
  if (status.textContent.startsWith('保存容量が不足しています。')) return 'quota';
  if (status.textContent === 'バックアップと開く場所が一致しません。') return 'changed';
  const detail = app.querySelector('.lv-validation-status + .lv-failure-details:not([hidden]) pre, ' +
    '.lv-recovery-refusal details:not([hidden]) p, .lv-first-restore-panel > .lv-failure-details:not([hidden]) pre')?.textContent ?? '';
  if (detail === 'Invalid package control (zip-short-read)' ||
      /^(?:NotReadableError(?:$|:)|The operation failed \(NotReadableError\)\.?$|The requested file could not be read\b)/.test(detail)) return 'fileRead';
  if (/^Invalid package control \((?:zip-crc|checksum|entry-table)\)$/.test(detail)) return 'fileMismatch';
  if (/^Metadata source invalid \(full-source-(?:invalid|budget|dependencies)\)$/.test(detail)) return 'history';
  if (/^Invalid package control \(backup-[a-z-]+\)$/.test(detail)) return 'inventory';
  const recovery = /^Metadata source invalid \(restore-(orphan-database|database-missing|database-list|absence-history)\)$/.exec(detail);
  if (recovery) { report.recoveryDetail = recovery[1]; return 'unmatched'; }
  if (/^Metadata source invalid \(restore-(?:original-not-absent|absence-provenance)\)$/.test(detail)) return 'destination';
  if (detail.startsWith('Metadata source invalid (')) return 'savedState';
  if (/^(?:Out of memory|Not enough memory)\.?$/i.test(detail)) return 'memory';
  return fallback;
}

const idleStatus = () => app.querySelector('.lv-validation-status[aria-busy="false"]');

async function prepareBackup(file, report, note) {
  if (!file.size) throw Error('fileEmpty');
  const picker = app.querySelector('input[type="file"][aria-label="ファイルを選択"]');
  try {
    const transfer = new DataTransfer();
    transfer.items.add(file);
    picker.files = transfer.files;
  } catch { throw Error('fileTransfer'); }
  if (picker.files.length !== 1 || picker.files[0].size !== file.size) throw Error('fileTransfer');
  note(1);
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  return until(() => {
    const status = idleStatus();
    if (!status) return;
    const actions = shown('.lv-first-restore-actions button').filter(el => !el.disabled);
    const restore = actions.find(el => el.textContent === 'このファイルから再開');
    if (restore) { note(6); return restore; }
    if (actions.some(el => el.textContent === '編集する')) throw Error('readOnly');
    if (actions.length) throw Error(backupFailure(status, 'destination', report));
    if (shown('.lv-conversion-choice').length) throw Error('conversion');
    if (shown('.lv-home-create, .lv-update-destination, .lv-review-workspace, .lv-review-opening').length)
      throw Error('format');
    if (app.querySelector('.lv-home-picker[data-reselect="true"]')) throw Error(backupFailure(status, 'fileCheck', report));
    if (button('選択を取り消す') || shown('.lv-recovery-refusal').length)
      throw Error(backupFailure(status, 'preparation', report));
  }, 180000);
}

async function choosePin(id, sample) {
  const ids = id ? [id] : await until(() => pins().length && pins().map(el => el.dataset.captionId));
  for (const candidate of ids) {
    const marker = await until(() => pins().find(el => el.dataset.captionId === candidate));
    marker.click();
    await until(() => active(candidate) && caption());
    if (sample && caption().textContent.trim() !== 'パネルの傷') throw Error('record');
    if (id || photoButton()) return candidate;
    if (shown('.lv-mobile-pin-media').length) {
      await openDetails(candidate);
      if (photoButton()) return candidate;
      stage();
      await until(ready, 120000);
    }
  }
  throw Error(id ? 'record' : 'noPhoto');
}

async function openDetails(id) {
  const open = shown('.lv-mobile-pin-actions button').find(el => el.textContent.includes('記録を開く'));
  // A narrow window with a mouse has a desktop callout but a separate record tab.
  const tab = !open && !body() && button('3D')?.getAttribute('aria-pressed') === 'true'
    ? shown('#lv-project-tab-captions').find(el => !el.disabled) : undefined;
  const control = open ?? tab;
  if (control && !active(id)) throw Error('record');
  control?.click();
  const text = await until(body);
  if (!control && !active(id) && ready()) throw Error('record');
  return text;
}

async function photograph(id, sample, note) {
  const text = await openDetails(id);
  if (sample && !text.value.includes('右側に細い傷')) throw Error('record');
  const photo = await until(photoButton);
  note(1);
  photo.click();
  const image = await until(() => shown('dialog.lv-media-viewer[open] img')
    .find(img => img.complete && img.naturalWidth && img.naturalHeight));
  note(2);
  await image.decode();
  note(3);
  if (sample && (image.naturalWidth !== 320 || image.naturalHeight !== 240)) throw Error('image');
}

async function returnToPin(id, note, renderNote) {
  const control = await until(() => button('3Dでピンを見る'));
  note(0);
  control.click();
  await waitForPins(id, note, renderNote, 'return');
}

async function edit(id, expected, note) {
  await choosePin(id, false);
  const text = await openDetails(id);
  if (text.value === expected) throw Error('record');
  note(0);
  text.value = expected;
  note(1);
  text.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => ['pending', 'saving'].includes(saveState()), 3000);
  note(2);
  await until(() => {
    if (saveState() === 'failed') throw Error('save');
    return saveState() === 'saved' && body()?.value === expected;
  }, 90000);
  note(3);
}

// The record list works before the compact 3D view is started. Locate the
// original record by identity even when the list has virtualized its rows.
async function verifyRecord(resume, expected, note) {
  const search = await until(() => shown('.lv-caption-search input[type="search"]').find(el => !el.disabled));
  search.value = expected;
  search.dispatchEvent(new Event('input', { bubbles: true }));
  const row = await until(() => shown('.lv-caption-select').find(el => el.dataset.recordId === resume.pin && !el.disabled));
  row.click();
  const text = await until(body);
  if (!row.isConnected || row.dataset.recordId !== resume.pin ||
      row.getAttribute('aria-current') !== 'true' || project() !== resume.run) throw Error('record');
  note(0);
  const saved = app.querySelector('.lv-caption-detail [data-caption-field="body"] p');
  note(1);
  if (saved?.textContent !== expected || text.value !== expected || saveState() !== 'saved') throw Error('record');
  note(2);
}

async function turnCamera(note, renderNote) {
  const axis = await until(() => shown('.lv-project-camera button[data-axis]')
    .find(el => !el.disabled && el.dataset.sign === '1' && el.getAttribute('aria-pressed') === 'false'));
  const geometry = () => shown('.lv-project-camera button[data-axis]').map(el => [el.style.left, el.style.top]).join();
  const before = geometry();
  note(2);
  axis.click();
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  await until(() => {
    const warning = inspectStage(renderNote);
    if (!interactive() || axis.getAttribute('aria-pressed') !== 'true' || geometry() === before) return false;
    note(5);
    const canvas = stageCanvas();
    if (!ready(canvas)) return false;
    noteComposition(renderNote, canvas);
    if (warning) renderNote('partial', warning);
    return true;
  });
  note(3);
}

export async function exercise({ step, file, resume, entry, report, mark, verifyStorage }) {
  const expected = '自動検証 ' + report.nonce;
  if (resume) history.replaceState(null, '', '?v=__CHECK_VERSION__&run=' + resume.run);
  const home = async () => {
    await import(entry);
    const sample = await until(() => button('サンプルで試す'));
    verifyStorage();
    mark(0);
    return sample;
  };
  // Keep the original open deadline across both measurements.
  const openDeadline = resume ? undefined : performance.now() + 420000;
  const restore = file && await step('inspect', async () => {
    await home();
    return prepareBackup(file, report, mark);
  }, openDeadline);
  await step(resume ? 'reopen' : file ? 'restore' : 'load', async () => {
    if (resume) { await import(entry); mark(0); }
    else if (file) { mark(0); restore.click(); }
    else { const sample = await home(); mark(1); sample.click(); }
    await until(() => {
      if (modelFailed()) throw Error('model');
      if (file) {
        // Existing numbered progress is a presentation signal, never proof a write completed.
        const counter = app.querySelector('.lv-restore-progress .lv-restore-counter:not([hidden])');
        const phase = /^工程 ([1-4]) \/ 4$/.exec(counter?.textContent ?? '');
        if (phase) mark(Number(phase[1]));
      }
      const status = file && idleStatus();
      if (status && shown('.lv-first-restore-panel, .lv-recovery-refusal').length)
        throw Error(backupFailure(status, 'restore', report));
      return button('閲覧する');
    }, 240000);
    if (resume) verifyStorage();
    if (!/^[0-9a-f]{32}$/.test(project()) || resume && project() !== resume.run) throw Error('record');
    mark(resume ? 1 : file ? 5 : 2);
  }, openDeadline);
  if (resume) await step('readback', () => verifyRecord(resume, expected, mark));
  await step(resume ? 'check3d' : 'stage', async renderNote => {
    stage(mark);
    // The wide view may already have markers when its scene was just
    // installed. Allow the viewport to present the selected record first.
    if (resume) await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    await waitForPins(resume?.pin, mark, renderNote, resume ? 'reopen' : 'first');
    if (resume) {
      const id = await choosePin(resume.pin, report.sample);
      const text = await openDetails(id);
      if (text.value !== expected || saveState() !== 'saved') throw Error('record');
    }
  });
  if (resume) return;
  const run = project();
  let pin;
  for (let i = 0; i < report.rounds; i++) {
    await step('photo', async () => {
      pin = await choosePin(pin, report.sample);
      mark(0);
      await photograph(pin, report.sample, mark);
    });
    await step('return', renderNote => returnToPin(pin, mark, renderNote));
  }
  await step('save', () => edit(pin, expected, mark));
  if (project() !== run) throw Error('record');
  await step('camera', async renderNote => {
    stage(mark);
    await waitForPins(pin, undefined, renderNote, 'camera');
    noteReturn(mark, 6);
    await turnCamera(mark, renderNote);
  });
  return { run, pin };
}
