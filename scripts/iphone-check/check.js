import { clearCheck, isolate, probe, withOwner } from './storage.js?v=__CHECK_VERSION__';
import { exercise, cancelExercise } from './exercise.js?v=__CHECK_VERSION__';
import { addMark, addLifecycle, diagnosticReport, recoveryCodes, restorePhases, renderNotes, revision, knownRevision, warningText } from './diagnostics.js?v=__CHECK_VERSION__';
import { appendTrace, drawing, drawingTimer, executionLog, externalKind, lastDrawPhase, lastRestorePhase, newTrace, readTrace, renderSummary, traceClock } from './execution.js?v=__CHECK_VERSION__';

const entry = document.querySelector('script[data-desktop]').dataset.desktop;
const stamp = '__CHECK_VERSION__';
const checkPath = location.pathname + '?v=' + stamp;
document.getElementById('check-loading').hidden = true;
document.querySelector('#lv-check header span').textContent = '非公開 · ' + revision;
const key = 'lociview.safari-check.v1';
const el = id => document.getElementById(id);
const stages = {
  clean: '前回の検証データの整理', storage: '保存と読み戻し', load: 'プロジェクトを開く',
  inspect: 'バックアップの確認', restore: 'バックアップの復元',
  stage: '3Dとピンの表示', photo: 'ピンから写真を表示', return: '同じピンに戻る',
  save: '本文の自動保存', camera: 'カメラの向きを変更', reload: 'ページの再読み込み',
  reopen: 'プロジェクトを再開', check3d: '3Dとピンを再表示', readback: '同じピンの本文を照合',
  cleanup: '検証用のコピーを削除',
};
const reasons = {
  occupied: '別のタブで検証中です。そちらを確認してください。',
  isolation: 'この環境では検証用の保存領域を分けられません。通常のプロジェクトは開いていません。',
  storage: '検証用のデータを確認できませんでした。Safariの通常タブで空き容量をご確認ください。',
  empty: '書き込み後に読み戻したデータが空でした（0バイト）。検証を停止しました。',
  bytes: '書き込んだデータと読み戻した内容が一致しません。',
  timeout: '時間内に次の画面に進めませんでした。',
  stageHidden: '3D画面を表示できないまま時間切れになりました。',
  stageBusy: '時間切れの時点で、3Dの準備が続いていました。',
  stageNotice: '3D画面に通知があり、選べるピンを時間内に確認できませんでした。',
  pins: '3Dの準備表示は消えましたが、画面内に選べるピンが見つかりませんでした。',
  pinReturn: '3D画面で元のピンが選ばれていることを確認できませんでした。',
  photoOpen: '時間内に写真の画面が閉じませんでした。',
  model: 'モデルの読み込みに失敗しました。',
  jpeg: 'モデル内のJPEG画像を表示できませんでした。',
  png: 'モデル内のPNG画像を表示できませんでした。',
  texture: 'モデル表面の画像を表示できませんでした。',
  textureSize: 'この環境でモデル表面の画像を原寸表示できませんでした。',
  resources: '表示用のメモリをアプリの設定範囲内で確保できませんでした。',
  webgl: '3D描画を開始できませんでした（WebGL）。',
  contextLost: '3D描画が途中で中断されました（WebGL）。',
  transfer: 'GPUへの画像転送処理でエラーが発生しました。',
  renderStopped: '3D表示が停止しました。記録は保持されています。',
  render: '3D画面に再試行の案内が出ています。',
  retryNoPin: '3D画面に再試行の案内があり、対象のピンを操作できません。',
  record: '同じピンと記録の内容を確認できませんでした。',
  noPhoto: '表示中のピンに添付が見つかりません。写真付きのバックアップでお試しください。',
  image: '写真の表示を確認できませんでした。',
  format: 'LociViewの「ファイルに保存」で作ったバックアップを選んでください。',
  conversion: '変換が必要なファイルです。検証には変換後に「ファイルに保存」で作ったバックアップを選んでください。',
  fileEmpty: '選んだファイルは0バイトです。バックアップを端末に保存し直してください。',
  fileTransfer: '選んだファイルを検証画面から渡せませんでした。Safariでページを開き直してください。',
  fileRead: 'バックアップを最後まで読み取れませんでした。「このiPhone内」に保存してから選び直してください。',
  fileMismatch: 'ZIP内のデータと照合情報が一致しません。元のバックアップを取得し直してください。',
  fileCheck: 'バックアップの内容を確認できませんでした。ZIPを展開せず、端末に保存してから選び直してください。',
  preparation: '復元を開始できませんでした。元のファイルは変更していません。',
  history: '記録の編集履歴を確認できませんでした。元のファイルは変更していません。',
  inventory: 'バックアップの記録と収録内容を照合できませんでした。',
  changed: '再確認したバックアップが最初の選択と一致しませんでした。',
  databaseList: 'ブラウザから保存先の一覧を取得できませんでした。',
  unmatched: '検証用の保存先と復元の記録が一致しませんでした。',
  destination: '検証用の保存先が空であることを確認できませんでした。',
  readOnly: '検証用の保存先を編集できないため、復元を開始しませんでした。',
  savedState: 'プロジェクトの管理情報を確認できませんでした。',
  memory: 'ブラウザがメモリ不足を報告しました。',
  restore: '検証用のコピーを復元できませんでした。元のファイルは変更していません。',
  quota: 'ブラウザの保存容量が不足しています。サイトのデータは削除せず、端末の空き容量を確認してください。',
  save: '検証用の本文を保存できませんでした。',
  cleanup: '検証用のコピーが残っています。他の検証タブを閉じてから削除できます。',
  hidden: '画面を離れたため中断しました。再度開始するには、このページを表示したままにしてください。',
  stopped: '検証を中止しました。',
  interrupted: '前回の検証は途中で終了しました。最後に記録した工程を表示しています。',
  result: '検証結果を保存できないため停止しました。空き容量を確認し、ページを開き直してください。',
  error: '検証を完了できませんでした。最後の工程を確認してください。',
};
const titles = { passed: '検証が完了しました', warning: '記録の照合完了・3D表示に制限あり', stopped: '検証を中断しました', failed: '検証が止まりました', finishing: '検証用のコピーを削除中' };
const picker = el('archive');
let store, running = false, report, wake, leaving = false;
let startError, freshNavigation, clock, observationsPaused = false;
// Observe the existing checks only. No extra storage requests or project data.
const inspection = {
  get active() { return !leaving && report.current === 'inspect'; },
  lists: 0,
  note: mark,
};
const checkpoints = {
  archive: '保存先の確認前', lock: '保存先へのアクセスを要求',
  first: '保存先の一覧を取得', second: '復元先を再確認', generations: '復元履歴の一覧を取得',
};
const fileSize = bytes => Number.isSafeInteger(bytes) ? '（' + bytes.toLocaleString('ja-JP') + ' バイト）' : '';

function display() {
  const checking = report.state === 'running' || report.state === 'finishing';
  el('options').hidden = checking;
  el('stop').hidden = report.state !== 'running';
  el('copy').hidden = checking;
  el('clean').hidden = !report.dirty;
  el('report').hidden = false;
  el('report').dataset.state = report.state;
  const lap = report.steps.filter(([name]) => name === 'return').length + 1;
  const progress = ['photo','return'].includes(report.current) ? '（' + lap + '/' + report.rounds + '）' : '';
  el('outcome').textContent = checking ? '検証中 · ' + stages[report.current] + progress : titles[report.state];
  const incomplete = !checking && report.current ? stages[report.current] + 'で停止。' : '';
  el('message').textContent = checking ? 'この画面を表示したままお待ちください。'
    : report.state === 'passed' || report.state === 'warning' ? '再読み込み後も同じピンに保存した本文が残っています。' : incomplete + reasons[report.reason];
  if (report.warning) el('message').textContent += warningText(report.warning);
  if (!checking && report.current === 'check3d' && report.steps.some(([name]) => name === 'readback'))
    el('message').textContent += '再開後の記録一覧で保存済みの本文は確認できました。';
  if (!checking && Object.hasOwn(checkpoints, report.checkpoint))
    el('message').textContent += '（' + checkpoints[report.checkpoint] + '）';
  // The text is fixed, never copy the DOM detail or database/project identifiers.
  const recoveryDetail = recoveryCodes.indexOf(report.recoveryDetail);
  if (!checking && report.reason === 'unmatched' && recoveryDetail !== -1)
    el('message').textContent += '［診断 R' + (1 + recoveryDetail) + '］';
  if (!checking && report.previousListing === true)
    el('message').textContent += '一覧に残っていた別の検証データは分けて扱いました。';
  const when = new Date(report.created).toLocaleString('ja-JP');
  const source = report.sample ? '内蔵サンプル' : 'バックアップ' + fileSize(report.backupBytes);
  el('screen').textContent = [source, report.rounds + '回', when, report.size, report.build].join(' · ');
  const modes = checking ? '' : renderSummary(report, reasons).composition;
  if (modes) el('screen').prepend(modes, document.createElement('br'));
  el('breakdown').hidden = false;
  const list = el('steps');
  list.replaceChildren();
  const rows = report.current ? [...report.steps, [report.current, null]] : report.steps;
  for (const [stage, ms] of rows) {
    const row = document.createElement('li'), time = document.createElement('span');
    row.textContent = stages[stage];
    if (ms === null) row.setAttribute('aria-current', 'step');
    const stopped = Number.isFinite(report.stoppedAfter) ? (report.stoppedAfter / 1000).toFixed(2) + ' 秒で停止' : '未完了';
    time.textContent = ms === null ? (checking ? '確認中' : stopped) : (ms / 1000).toFixed(2) + ' 秒';
    row.append(time);
    list.append(row);
  }
}

function failure(reason) {
  el('report').hidden = false;
  el('report').dataset.state = 'failed';
  el('outcome').textContent = '検証を開始できません';
  startError = Object.hasOwn(reasons, reason) ? reason : 'error';
  el('message').textContent = reasons[startError];
  el('steps').replaceChildren();
  el('breakdown').hidden = true;
  el('screen').textContent = '';
  el('stop').hidden = el('clean').hidden = true;
  el('copy').hidden = false;
  el('copied').textContent = '';
  el('options').hidden = false;
}

function serializedReport() {
  const text = JSON.stringify(report);
  if (text.length <= 8192 || !report.trace?.drawingStats) return text;
  return JSON.stringify({ ...report, trace: { ...report.trace, drawingStats: undefined } });
}
function persist() {
  try { store.setItem(key, serializedReport()); }
  catch { storageFailure(); throw Error('result'); }
  display();
}

// Best effort only; don't redraw, grant authority or add I/O to storage recovery.
function observe(change) {
  if (!report || leaving || observationsPaused) return;
  const { observed, life, trace } = report;
  if (!change()) return;
  try { store.setItem(key, serializedReport()); }
  catch {
    report.observed = observed; report.life = life; report.trace = trace; observationsPaused = true;
  }
}
function record(event, value = null, stage = report?.current) {
  if (report) report.trace = appendTrace(report.trace, clock, event, stage, value, reasons);
}
function traceOnly(event, value) {
  observe(() => {
    const was = report.trace;
    record(event, value);
    return report.trace !== was;
  });
}
let drawingPhase = 0;
function mark(signal) {
  if (signal === (report?.current === 'camera' ? 5 : 7)) drawingPhase = 1;
  if (running) observe(() => {
    if (!addMark(report, report.steps.length, signal)) return false;
    record('milestone', signal);
    return true;
  });
}
function life(signal) {
  observe(() => {
    if (!addLifecycle(report, signal)) return false;
    record('lifecycle', signal);
    return true;
  });
}

function interrupted(last, invalidTicket = false) {
  report = last;
  const navigation = performance.getEntriesByType?.('navigation')?.[0]?.type;
  freshNavigation = navigation || 'unknown';
  // Observe the new document without writing anything back to a possibly still active owner.
  clock = traceClock(report.trace);
  record('external_reopen', externalKind(invalidTicket ? 'invalid_handoff' : freshNavigation));
  report.state = 'stopped';
  report.reason = 'interrupted';
  display();
}

function requireReload(reason) {
  cancelExercise();
  leaving = true;
  release();
  failure(reason);
  el('options').hidden = true;
  el('restart').hidden = false;
}
function storageFailure() { requireReload('result'); }

function readLast() {
  const stored = store.getItem(key);
  if (!stored || stored.length > 8192) return;
  const last = JSON.parse(stored);
  if (!last || !Array.isArray(last.steps) || last.steps.length > 30 || ![1, 3, 8].includes(last.rounds) ||
      typeof last.nonce !== 'string' || !/^[a-f0-9-]{36}$/.test(last.nonce) ||
      !last.steps.every(item => Array.isArray(item) && typeof item[0] === 'string' &&
        Object.hasOwn(stages, item[0]) && Number.isFinite(item[1]) && item[1] >= 0)) return;
  const known = (map, key) => typeof key === 'string' && Object.hasOwn(map, key) ? key : undefined;
  const priorBuild = knownRevision(last.build);
  const bundle = entry.split('/').pop();
  const build = priorBuild ? (last.build.startsWith(bundle + ' · ') ? bundle : '版番号未記録') + ' · ' + priorBuild : '版番号未記録';
  return {
    nonce: last.nonce, rounds: last.rounds, build,
    steps: last.steps.map(([stage, ms]) => [stage, ms]),
    created: Number.isSafeInteger(last.created) && last.created >= 0 && last.created < 4.2e12 ? last.created : undefined,
    size: typeof last.size === 'string' && /^\d{2,4} × \d{2,4}$/.test(last.size) ? last.size : '画面幅未記録',
    sample: last.sample === true, backupBytes: Number.isSafeInteger(last.backupBytes) &&
      last.backupBytes >= 0 && last.backupBytes < 10 ** 12 ? last.backupBytes : undefined,
    state: last.state === 'running' ? 'running' : known(titles, last.state),
    warning: warningText(last.warning) ? last.warning : undefined,
    dirty: typeof last.dirty === 'boolean' ? last.dirty : undefined, current: known(stages, last.current) ?? null,
    reason: known(reasons, last.reason), checkpoint: known(checkpoints, last.checkpoint),
    recoveryDetail: recoveryCodes.includes(last.recoveryDetail) ? last.recoveryDetail : undefined,
    previousListing: last.previousListing === true,
    stoppedAfter: Number.isFinite(last.stoppedAfter) && last.stoppedAfter >= 0 ? last.stoppedAfter : undefined,
    observed: Array.isArray(last.observed) ? last.observed.slice(0, 30)
      .map(value => Number.isSafeInteger(value) && value >= 0 && value < 8192 ? value : 0) : undefined,
    life: Number.isSafeInteger(last.life) && last.life >= 0 && last.life < 128 ? last.life : undefined,
    trace: readTrace(last.trace, reasons),
  };
}

async function screenOn() {
  try {
    const handle = await navigator.wakeLock?.request('screen');
    if (leaving) await handle?.release();
    else wake = handle;
  } catch { /* Optional, and never a substitute for visibility checks. */ }
}

function release() {
  void wake?.release().catch(() => {});
  wake = undefined;
}

async function bounded(work, ms) {
  let timer;
  try {
    return await Promise.race([work(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('timeout')), ms);
    })]);
  } finally { clearTimeout(timer); }
}

// Enable the existing app measurements on the isolated backup document only.
// Keep no raw names, detail objects or duplicate notifications in the report.
function observeRestore() {
  let observer;
  try {
    const phases = new Map(restorePhases.map(([name], index) => ['lociview.' + name, index]));
    observer = new PerformanceObserver(list => {
      for (const { name } of list.getEntries()) {
        if (report?.current === 'restore' && phases.has(name)) {
          traceOnly('restore_phase', phases.get(name));
          phases.delete(name);
        }
        if (name.startsWith('lociview.')) performance.clearMeasures(name);
      }
    });
    observer.observe({ entryTypes: ['measure'] });
    history.replaceState(history.state, '', checkPath + '&timings=1');
    return observer;
  } catch { observer?.disconnect(); }
}

// In this isolated document, persist the boundaries of native calls immediately.
// A page replacement can prevent queued PerformanceObserver callbacks.
function observeDrawing(stage, failed, renderNote) {
  const undo = [];
  const measure = drawingTimer(report.trace, stage);
  const fences = new WeakMap();
  const cropped = new WeakSet();
  let active = true;
  let uploadContext, uploadFence, lastSample = 0;
  const note = (id, crop = false) => {
    if (!active || !running || leaving || report.current !== stage) return;
    // Persist the first band and exceptional events immediately. Keep a
    // rolling in-memory tail for the repeated native calls, committed on
    // the next sample, milestone, stop or stage transition.
    try {
      if (crop || (uploadFence && id >= 5 && id <= 8)) {
        if (performance.now() - lastSample < 250) {
          if (!observationsPaused) record('draw_phase', id);
          return;
        }
        lastSample = performance.now();
      }
      traceOnly(stage === 'restore' ? 'restore_image' : 'draw_phase', id);
    } catch { /* Diagnostics are optional. */ }
  };
  function watch(owner, key, before, after, enabled = () => true, timed = false) {
    try {
      const original = owner?.[key];
      if (typeof original !== 'function') return;
      function wrapped(...args) {
        if (!enabled(args)) return Reflect.apply(original, this, args);
        const crop = key === 'createImageBitmap' && typeof ImageBitmap === 'function' && args[0] instanceof ImageBitmap;
        if (before !== null) note(before, crop);
        const phase = drawingPhase;
        const measured = measure && (owner !== gl || this.canvas?.getAttribute?.('aria-label') === '3Dモデルの表示');
        const started = measured && timed ? performance.now() : 0;
        let result;
        try { result = Reflect.apply(original, this, args); }
        catch (error) {
          if (key === 'createImageBitmap') note(10);
          if (key === 'getExtension') renderNote('extensionFailed');
          else if (key === 'clientWaitSync' || key === 'fenceSync') renderNote('syncFailed');
          else if (owner === gl) { note(9); failed(); }
          throw error;
        }
        if (measured && timed && key !== 'createImageBitmap') {
          const ms = performance.now() - started;
          measure(phase, key, ms);
          if (key === 'texSubImage2D') {
            const type = args[8] instanceof Uint8Array ? (args.length === 10 ? 'runs' : 'bytes')
              : args.at(-1) instanceof HTMLCanvasElement ? 'canvas' : 'bitmap';
            measure(phase, type, ms);
          }
        }
        if (key === 'getExtension') {
          if (!result) renderNote(args[0] === 'EXT_float_blend' ? 'noBlend' : 'noFloat');
        } else if (key === 'clientWaitSync' || key === 'fenceSync') {
          if (key === 'fenceSync' ? !result : result === this.WAIT_FAILED) renderNote('syncFailed');
          else if (key === 'fenceSync') {
            if (measured) fences.set(result, { phase, at: performance.now() });
            if (this === uploadContext && !uploadFence) uploadFence = result;
          } else if (result === this.ALREADY_SIGNALED || result === this.CONDITION_SATISFIED) {
            const fence = fences.get(args[0]);
            if (fence) {
              measure(fence.phase, 'fence', performance.now() - fence.at);
              fences.delete(args[0]);
            }
            if (this === uploadContext && uploadFence && args[0] === uploadFence) renderNote('uploadDrained');
          }
        } else if (key === 'getError') {
          // Observe only the application's own reads. Never consume an error.
          if (result) note(result === this.OUT_OF_MEMORY ? 13 : result === this.CONTEXT_LOST_WEBGL ? 14 : 15);
          if (result === this.CONTEXT_LOST_WEBGL && this.canvas?.getAttribute?.('aria-label') === '3Dモデルの表示') failed('contextLost');
        } else if (key === 'createImageBitmap') {
          result.then(bitmap => {
            if (crop) cropped.add(bitmap);
            if (active && measured) measure(phase, crop ? 'bitmap_crop' : 'decode', performance.now() - started);
            note(after, crop);
          }, () => note(10));
        } else if (after !== null) {
          if (after === 6 && !uploadContext && this.canvas?.getAttribute?.('aria-label') === '3Dモデルの表示') uploadContext = this;
          note(after, key === 'close' && cropped.has(this));
        }
        return result;
      }
      owner[key] = wrapped;
      undo.push(() => { if (owner[key] === wrapped) owner[key] = original; });
    } catch { /* Some browsers expose read-only methods. */ }
  }
  watch(window, 'createImageBitmap', 0, 1, undefined, true);
  watch(window.ImageBitmap?.prototype, 'close', null, 2);
  const gl = window.WebGL2RenderingContext?.prototype;
  if (drawing.includes(stage)) {
    watch(window.CanvasRenderingContext2D?.prototype, 'drawImage', null, null,
      args => args.length === 9 && typeof ImageBitmap === 'function' && args[0] instanceof ImageBitmap, true);
    watch(window.CanvasRenderingContext2D?.prototype, 'getImageData', null, null, undefined, true);
    watch(gl, 'copyTexSubImage2D', null, null, undefined, true);
    watch(gl, 'getExtension', null, null, args => ['EXT_float_blend', 'EXT_color_buffer_float'].includes(args[0]));
    watch(gl, 'fenceSync', null, null);
    watch(gl, 'clientWaitSync', null, null);
  }
  watch(gl, 'texStorage2D', 3, 4, args => args[1] > 1);
  watch(gl, 'texSubImage2D', 11, 12, args => args.length === 9 && args[6] === gl.RGBA && args[7] === gl.FLOAT &&
    args[8] instanceof Float32Array && args[8].length === args[4] * args[5] * 4);
  watch(gl, 'getError', null, null);
  watch(gl, 'texSubImage2D', 5, 6, args => (typeof ImageBitmap === 'function' && args.at(-1) instanceof ImageBitmap) ||
    args.at(-1) instanceof ImageData || args.at(-1) instanceof HTMLCanvasElement ||
    (args[6] === gl.RGBA && args[7] === gl.UNSIGNED_BYTE && args[8] instanceof Uint8Array && args[8].byteLength > 4), true);
  watch(gl, 'generateMipmap', 7, 8, undefined, true);
  return () => {
    active = false;
    // Unwind stacked observers of the same WebGL method in reverse order.
    for (const restore of undo.reverse()) try { restore(); } catch { /* Isolated document. */ }
  };
}

let stepStarted;
async function step(stage, work, deadline) {
  if (leaving || document.hidden) throw Error('hidden');
  report.current = stage;
  drawingPhase = 0;
  stepStarted = performance.now();
  record('stage_start');
  persist();
  const start = performance.now();
  // Also covers hangs outside DOM polling (image.decode, OPFS and module loading).
  const timeout = deadline === undefined ? (stage === 'photo' ? 60000 : 240000) : deadline - start;
  let graphicsFailure;
  const seen = new Set();
  function renderNote(code, warning) {
    if (!running || leaving || report.current !== stage || !drawing.includes(stage)) return;
    const id = renderNotes.findIndex(([name]) => name === code);
    if (id < 0 || seen.has(id)) return;
    seen.add(id);
    // A partial result must survive a handoff even if optional tracing stops.
    if (warningText(warning) && !report.warning) {
      report.warning = warning;
      persist();
    }
    traceOnly('render_note', id);
  }
  const unwatch = !report.sample && (stage === 'restore' || drawing.includes(stage)) ? observeDrawing(stage, (reason = 'transfer') => {
    if (stage !== 'restore') graphicsFailure ??= reason;
  }, renderNote) : undefined;
  let value;
  try {
    if (timeout <= 0) throw Error('timeout');
    value = await bounded(() => work(renderNote), timeout);
    if (graphicsFailure) throw Error(graphicsFailure);
  } catch (error) {
    if (!leaving) {
      report.stoppedAfter = Math.round(performance.now() - start);
      if (stage === 'inspect') {
        report.checkpoint = !inspection.requested ? 'archive'
          : ['lock', 'first', 'second', 'generations'][Math.min(inspection.lists, 3)];
        if (inspection.listFailed && error?.message === 'preparation') throw Error('databaseList');
      }
    }
    throw error;
  } finally {
    unwatch?.();
    if (stage === 'inspect' && inspection.previous) report.previousListing = true;
  }
  if (leaving || document.hidden) throw Error('hidden');
  record('stage_complete');
  report.steps.push([stage, Math.round(performance.now() - start)]);
  report.current = null;
  return value;
}

// A single same-tab handoff, bound to this build and test. No URL accepts a request to start.
function navigate(next, target) {
  const ticket = crypto.randomUUID();
  try {
    sessionStorage.setItem(key, JSON.stringify({ next, target, nonce: report.nonce, ticket, entry, revision, stamp, at: Date.now() }));
    history.replaceState({ ticket }, '', checkPath);
  }
  catch { storageFailure(); return; }
  life(next === 'verify' ? 2 : 4);
  leaving = true;
  release();
  location.reload();
}

function stop(reason) {
  if (!running || leaving) return;
  cancelExercise();
  report.state = ['hidden', 'stopped'].includes(reason) ? 'stopped' : 'failed';
  report.reason = Object.hasOwn(reasons, reason) ? reason : 'error';
  // The check has already classified the outcome; keep its fixed source code, not error text.
  if (report.reason === 'unmatched' && recoveryCodes.includes(report.recoveryDetail))
    record('internal_error', 'restore-' + report.recoveryDetail);
  record('stop', report.reason);
  try { persist(); } catch { return; }
  navigate('cleanup');
}

async function cleanup(sameRevision = true) {
  if (!clock) clock = traceClock(report.trace);
  // The previous document released the app. Always finish the reserved cleanup,
  // even if the foreground check can no longer be credited.
  let hidden = document.hidden;
  const observe = () => { if (document.hidden) { hidden = true; life(0); } };
  document.addEventListener('visibilitychange', observe);
  try {
    life(5);
    await bounded(clearCheck, 30000);
    report.dirty = false;
    life(6);
    if (report.state === 'finishing') {
      if (!sameRevision || hidden || document.hidden) {
        report.state = 'stopped';
        report.reason = sameRevision ? 'hidden' : 'interrupted';
      } else report.state = report.warning ? 'warning' : 'passed';
      report.current = null;
    }
  } catch (error) {
    traceOnly('lifecycle', 8);
    if (report.state === 'finishing') {
      report.state = 'failed';
      report.reason = 'cleanup';
      report.current = 'cleanup';
    }
    // Racing a deadline doesn't cancel IndexedDB or OPFS. Retire this
    // document before another check may reuse its reserved storage.
    if (error.message === 'timeout') {
      persist();
      requireReload('cleanup');
      return;
    }
  } finally { document.removeEventListener('visibilitychange', observe); }
  persist();
}

async function run(handoff, file) {
  if (handoff) {
    report = readLast();
    if (!report || report.nonce !== handoff.nonce || handoff.entry !== entry || !Number.isSafeInteger(handoff.at) ||
        Date.now() - handoff.at > 60000 || handoff.at > Date.now()) throw Error('interrupted');
    if (handoff.next === 'cleanup' && ['finishing', 'failed', 'stopped'].includes(report.state)) {
      clock = traceClock(report.trace);
      traceOnly('lifecycle', 7);
      return cleanup(handoff.revision === revision && handoff.stamp === stamp);
    }
    if (handoff.stamp !== stamp || handoff.revision !== revision || handoff.next !== 'verify' || report.state !== 'running' || report.current !== 'reload' ||
        !/^[a-f0-9]{32}$/.test(handoff.target?.run) || typeof handoff.target.pin !== 'string' ||
        !handoff.target.pin || handoff.target.pin.length > 256) throw Error('interrupted');
    clock = traceClock(report.trace);
    life(3);
    report.steps.push(['reload', Date.now() - handoff.at]);
  } else {
    if (document.hidden) throw Error('hidden');
    report = { nonce: crypto.randomUUID(), created: Date.now(), sample: !file, backupBytes: file?.size,
      size: innerWidth + ' × ' + innerHeight, build: entry.split('/').pop() + ' · ' + revision,
      rounds: Number(el('rounds').querySelector('input:checked').value),
      steps: [], dirty: true, state: 'running', trace: newTrace() };
    clock = traceClock(report.trace);
  }
  running = true;
  startError = freshNavigation = undefined;
  observationsPaused = false;
  el('copied').textContent = '';
  el('lv-check').scrollTop = 0;
  el('breakdown').open = true;
  void screenOn();
  try {
    if (!handoff) await step('clean', () => clearCheck(mark));
    const scope = await step('storage', async () => {
      const isolated = await isolate(!!handoff, report.nonce, file ? inspection : undefined);
      if (typeof isolated?.verify !== 'function') throw Error('isolation');
      mark(0);
      await probe(isolated.directory, mark);
      return isolated;
    });
    const verifyStorage = () => {
      scope.verify();
      traceOnly('lifecycle', 9);
    };
    const observer = file ? observeRestore() : undefined;
    const target = await exercise({ step, entry, file, resume: handoff?.target, report, mark, verifyStorage })
      .finally(() => observer?.disconnect());
    if (leaving) return;
    report.current = handoff ? 'cleanup' : 'reload';
    if (handoff) report.state = 'finishing';
    persist();
    navigate(handoff ? 'cleanup' : 'verify', target);
  } catch (error) {
    const fallback = report.current === 'clean' || report.current === 'storage' ? 'storage' : 'error';
    stop(Object.hasOwn(reasons, error.message) ? error.message : fallback);
  }
}

function exclusively(work) {
  if (running) return;
  el('start').disabled = true;
  el('clean').disabled = true;
  withOwner(async () => {
    try { await work(); }
    finally {
      // Even if recording the failure itself failed, the old app or a native
      // deletion may still be active. Hold ownership until document retirement.
      if (leaving) await new Promise(resolve => window.addEventListener('pagehide', resolve, { once: true }));
    }
  }).catch(error => {
    release();
    failure(error.message);
  }).finally(() => {
    if (!running) el('start').disabled = el('clean').disabled = false;
  });
}

el('start').onclick = () => {
  const file = picker.files[0];
  exclusively(() => run(null, file));
};
el('restart').onclick = () => location.reload();
el('stop').onclick = () => stop('stopped');
el('clean').onclick = () => exclusively(async () => {
  const last = readLast();
  if (!last?.dirty || last.nonce !== report.nonce) throw Error('interrupted');
  await cleanup();
});
el('pick').onclick = () => {
  if (picker.files.length) { picker.value = ''; picker.onchange(); }
  else picker.click();
};
picker.onchange = () => {
  const file = picker.files[0];
  el('source').textContent = file ? file.name + fileSize(file.size) : '内蔵サンプル';
  el('pick').textContent = file ? '内蔵サンプルに戻す' : 'バックアップを選ぶ';
};
el('copy').onclick = async () => {
  let copy = report;
  if (startError) {
    copy = undefined;
    if (['result', 'cleanup'].includes(startError)) {
      try {
        const last = readLast();
        if (last && last.nonce === report?.nonce)
          copy = { ...last, state: 'stopped', reason: 'interrupted' };
      } catch { /* A failed storage read is not a report. */ }
    }
  }
  const options = { stages, reasons, titles, checkpoints, asset: entry.split('/').pop(), freshNavigation, startError,
    lastRestore: lastRestorePhase(copy, reasons), lastDraw: lastDrawPhase(copy, reasons), renderSummary: renderSummary(copy, reasons).full };
  const text = '要約\n' + diagnosticReport(copy, options) + '\n\n実行ログ（JSON）\n' + executionLog(copy, options);
  try { await navigator.clipboard.writeText(text); el('copied').textContent = 'コピーしました'; }
  catch { el('copied').textContent = text; }
};
document.addEventListener('visibilitychange', () => {
  if (document.hidden && running && !leaving) { life(0); stop('hidden'); }
});
window.addEventListener('pageshow', event => {
  if (event.persisted && running && !leaving) traceOnly('lifecycle', 10);
});
window.addEventListener('pagehide', () => {
  if (running && !leaving) life(1);
  release();
});
document.addEventListener('webglcontextlost', event => {
  if (!running || leaving || !report?.current || !(event.target instanceof HTMLCanvasElement) ||
      event.target.getAttribute('aria-label') !== '3Dモデルの表示' || !el('app').contains(event.target)) return;
  if (drawing.includes(report.current)) mark(report.current === 'camera' ? 4 : 6);
  report.stoppedAfter = Math.round(performance.now() - stepStarted);
  stop('contextLost');
}, true);
// This document only ever contains a disposable copy. Its in-progress picker
// must not block the check's own cancel/cleanup navigation.
window.addEventListener('beforeunload', event => {
  if (leaving) event.stopImmediatePropagation();
}, { capture: true });

// A modal photo is in the top layer, above any z-index. Keep Stop available
// even if the decoder stalls, without closing or replacing the viewer.
const panel = el('lv-check');
new MutationObserver(() => {
  const parent = document.querySelector('#app dialog[open]') ?? document.body;
  if (panel.parentNode !== parent) parent.append(panel);
}).observe(el('app'), { subtree: true, attributes: true, attributeFilter: ['open'] });

try {
  const ticket = history.state?.ticket;
  history.replaceState(null, '', checkPath);
  store = window.localStorage;
  if (!navigator.locks || !navigator.storage?.getDirectory || !window.indexedDB?.databases) throw Error('isolation');
  const handoff = JSON.parse(sessionStorage.getItem(key) ?? 'null');
  sessionStorage.removeItem(key);
  // A fresh link has no matching history state. Navigation Timing may be
  // unavailable, so it is not the source of permission to resume.
  if (handoff && typeof ticket === 'string' && ticket === handoff.ticket) {
    exclusively(async () => {
      try { await run(handoff); }
      catch (error) {
        if (error?.message !== 'interrupted' || !report) throw error;
        // A stale or invalid ticket is not permission to resume or to credit this check.
        interrupted(report, true);
      }
    });
  } else {
    report = readLast();
    if (report) {
      if (['running', 'finishing'].includes(report.state)) interrupted(report);
      else display();
    }
    el('start').disabled = false;
  }
} catch { failure('isolation'); }
