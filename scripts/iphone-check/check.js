import { clearCheck, isolate, probe, withOwner } from './storage.js';
import { exercise, cancelExercise } from './exercise.js';

const entry = document.querySelector('script[data-desktop]').dataset.desktop;
const revision = '検証5';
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
  render: '3D画面に再試行の案内が出ています。',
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
const titles = { passed: '検証が完了しました', stopped: '検証を中断しました', failed: '検証が止まりました', finishing: '検証用のコピーを削除中' };
const picker = el('archive');
let store, running = false, report, wake, leaving = false;
// Observe the existing checks only. No extra storage requests or project data.
const inspection = {
  get active() { return !leaving && report.current === 'inspect'; },
  lists: 0,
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
    : report.state === 'passed' ? '再読み込み後も同じピンに保存した本文が残っています。' : incomplete + reasons[report.reason];
  if (!checking && Object.hasOwn(checkpoints, report.checkpoint))
    el('message').textContent += '（' + checkpoints[report.checkpoint] + '）';
  // The text is fixed, never copy the DOM detail or database/project identifiers.
  const recoveryDetail = ['orphan-database', 'database-missing', 'database-list', 'absence-history'].indexOf(report.recoveryDetail);
  if (!checking && report.reason === 'unmatched' && recoveryDetail !== -1)
    el('message').textContent += '［診断 R' + (1 + recoveryDetail) + '］';
  if (!checking && report.previousListing === true)
    el('message').textContent += '一覧に残っていた別の検証データは分けて扱いました。';
  const when = new Date(report.created).toLocaleString('ja-JP');
  const source = report.sample ? '内蔵サンプル' : 'バックアップ' + fileSize(report.backupBytes);
  el('screen').textContent = [source, report.rounds + '回', when, report.size, report.build].join(' · ');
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
  el('message').textContent = reasons[reason] ?? reasons.error;
  el('steps').replaceChildren();
  el('breakdown').hidden = true;
  el('screen').textContent = '';
  el('stop').hidden = el('copy').hidden = el('clean').hidden = true;
  el('options').hidden = false;
}

function persist() {
  try { store.setItem(key, JSON.stringify(report)); }
  catch { storageFailure(); throw Error('result'); }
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
  const last = JSON.parse(store.getItem(key) ?? 'null');
  if (!last || !Array.isArray(last.steps) || last.steps.length > 30 || ![1, 3, 8].includes(last.rounds) ||
      !/^[a-f0-9-]{36}$/.test(last.nonce) || !last.steps.every(item => Array.isArray(item) &&
        Object.hasOwn(stages, item[0]) && Number.isFinite(item[1]))) return;
  return last;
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

async function step(stage, work, deadline) {
  if (leaving || document.hidden) throw Error('hidden');
  report.current = stage;
  persist();
  const start = performance.now();
  // Also covers hangs outside DOM polling (image.decode, OPFS and module loading).
  const timeout = deadline === undefined ? (stage === 'photo' ? 60000 : 240000) : deadline - start;
  let value;
  try {
    if (timeout <= 0) throw Error('timeout');
    value = await bounded(work, timeout);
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
    if (stage === 'inspect' && inspection.previous) report.previousListing = true;
  }
  if (leaving || document.hidden) throw Error('hidden');
  report.steps.push([stage, Math.round(performance.now() - start)]);
  report.current = null;
  return value;
}

// A single same-tab handoff, bound to this build and test. No URL accepts a request to start.
function navigate(next, target) {
  const ticket = crypto.randomUUID();
  try {
    sessionStorage.setItem(key, JSON.stringify({ next, target, nonce: report.nonce, ticket, entry, revision, at: Date.now() }));
    history.replaceState({ ticket }, '', location.pathname);
  }
  catch { storageFailure(); return; }
  leaving = true;
  release();
  location.reload();
}

function stop(reason) {
  if (!running || leaving) return;
  cancelExercise();
  report.state = ['hidden', 'stopped'].includes(reason) ? 'stopped' : 'failed';
  report.reason = Object.hasOwn(reasons, reason) ? reason : 'error';
  try { persist(); } catch { return; }
  navigate('cleanup');
}

async function cleanup(sameRevision = true) {
  // The previous document released the app. Always finish the reserved cleanup,
  // even if the foreground check can no longer be credited.
  let hidden = document.hidden;
  const observe = () => { hidden ||= document.hidden; };
  document.addEventListener('visibilitychange', observe);
  try {
    await bounded(clearCheck, 30000);
    report.dirty = false;
    if (report.state === 'finishing') {
      if (!sameRevision || hidden || document.hidden) {
        report.state = 'stopped';
        report.reason = sameRevision ? 'hidden' : 'interrupted';
      } else report.state = 'passed';
      report.current = null;
    }
  } catch (error) {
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
    if (handoff.next === 'cleanup' && ['finishing', 'failed', 'stopped'].includes(report.state))
      return cleanup(handoff.revision === revision);
    if (handoff.revision !== revision || handoff.next !== 'verify' || report.state !== 'running' || report.current !== 'reload' ||
        !/^[a-f0-9]{32}$/.test(handoff.target?.run) || typeof handoff.target.pin !== 'string' ||
        !handoff.target.pin || handoff.target.pin.length > 256) throw Error('interrupted');
    report.steps.push(['reload', Date.now() - handoff.at]);
  } else {
    if (document.hidden) throw Error('hidden');
    report = { nonce: crypto.randomUUID(), created: Date.now(), sample: !file, backupBytes: file?.size,
      size: innerWidth + ' × ' + innerHeight, build: entry.split('/').pop() + ' · ' + revision,
      rounds: Number(el('rounds').querySelector('input:checked').value),
      steps: [], dirty: true, state: 'running' };
  }
  running = true;
  el('copied').textContent = '';
  el('lv-check').scrollTop = 0;
  el('breakdown').open = true;
  void screenOn();
  try {
    if (!handoff) await step('clean', clearCheck);
    await step('storage', async () => {
      const directory = await isolate(!!handoff, report.nonce, file ? inspection : undefined);
      await probe(directory);
    });
    const target = await exercise({ step, entry, file, resume: handoff?.target, report });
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
  const text = ['LociView · Safari', el('screen').textContent, el('outcome').textContent, el('message').textContent,
    ...Array.from(el('steps').children, row => row.firstChild.textContent + '  ' + row.lastChild.textContent)].join('\n');
  try { await navigator.clipboard.writeText(text); el('copied').textContent = 'コピーしました'; }
  catch { el('copied').textContent = text; }
};
document.addEventListener('visibilitychange', () => { if (document.hidden) stop('hidden'); });
window.addEventListener('pagehide', release);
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
  history.replaceState(null, '', location.pathname);
  store = window.localStorage;
  if (!navigator.locks || !navigator.storage?.getDirectory || !window.indexedDB?.databases) throw Error('isolation');
  const handoff = JSON.parse(sessionStorage.getItem(key) ?? 'null');
  sessionStorage.removeItem(key);
  // A fresh link has no matching history state. Navigation Timing may be
  // unavailable, so it is not the source of permission to resume.
  if (handoff && typeof ticket === 'string' && ticket === handoff.ticket) {
    exclusively(() => run(handoff));
  } else {
    report = readLast();
    if (report) {
      if (['running', 'finishing'].includes(report.state)) {
        report.state = 'stopped';
        report.reason = 'interrupted';
      }
      display();
    }
    el('start').disabled = false;
  }
} catch { failure('isolation'); }
