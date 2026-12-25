// This module describes observations, never authority to start, resume, or clean a check.
export const maxRows = 30;
const revisionNumber = 25;
export const revision = `検証${revisionNumber}`;
export function knownRevision(build) {
  const match = typeof build === 'string' && /^[^ ]+ · (検証([1-9][0-9]?))$/.exec(build);
  return match && Number(match[2]) <= revisionNumber ? match[1] : undefined;
}
export function warningText(code) {
  if (code === 'smooth') return '透過の面が非表示でした。';
  if (code === 'partial') return '3Dの一部に再試行の案内が残りました。';
  if (code === 'limited') return '一部の細部を読み込めず、直前の3D表示を維持しました。';
  return '';
}
// Fixed identifiers only. No GL strings, filenames or raw diagnostics.
export const compositionModes = new Map([
  ['weighted32', '32ビット'], ['weighted16', '16ビット'], ['standard', '標準合成'],
]);
export const renderNotes = [
  ['retry', '再試行の案内'], ['idle', '準備中の表示が終了'], ['target', '対象ピンあり'],
  ['detail', '細部を準備中'], ['partial', 'ピンを操作して続行'],
  ['smooth', '透過の面は非表示'], ['unsupported', '透過描画の機能が不足'],
  ['targetFailed', '透過描画の領域不足'], ['precision', '色の精度検査で停止'],
  ['blend', '透過の重なり検査で停止'], ['depth', '奥行き検査で停止'],
  ['smoothDraw', '透過の描画検査で停止'], ['noFloat', '浮動小数点の描画先が未対応'],
  ['noBlend', '32ビットの合成が未対応'], ['syncFailed', 'GPUの完了確認に失敗'],
  ['stopped', '3D表示が停止'], ['transfer', '画像転送に失敗'],
  ['extensionFailed', 'WebGLの機能確認で例外'],
  ...compositionModes,
  ['uploadDrained', '最初の転送分のGPU処理完了を確認'],
  ['limited_source', '細部の画像を準備できず表示を維持'],
  ['limited_transfer', '細部の転送に失敗し表示を維持'],
  ['limited_sync', '細部の転送完了を確認できず表示を維持'],
  ['limited_capacity', '細部の表示に必要な領域が不足し表示を維持'],
];
export const details = {
  clean: ['保存先の一覧', '検証用DBを削除', '専用フォルダを整理'],
  storage: ['専用領域に接続', '少量の書き込みを完了', '同じバイトを読み戻した'],
  load: ['ホームの操作を確認', 'サンプルを開く操作', 'プロジェクト画面を確認'],
  inspect: ['ホームの操作を確認', 'ZIPをアプリへ渡した', '保存先へのアクセスを要求', '保存先の一覧1回', '保存先の一覧2回', '保存先の一覧3回以上', '復元確認ボタンを確認'],
  restore: ['復元開始を選択', '復元先の準備を表示', '記録・素材の保存照合を表示', '記録または3Dの準備を表示', '復元先の確定または編集準備を表示', 'プロジェクト画面を確認'],
  stage: ['3Dを選ぶ操作', '既に3Dを選択済み', '表示されたキャンバス', '描画準備中の表示', '描画準備完了の表示', '操作できるピン', 'WebGLコンテキスト消失通知', 'ピン操作可能'],
  photo: ['ピンを選択', '添付を開く操作', '画像が読み込み済み', '画像デコード完了'],
  return: ['3Dへ戻る操作', '既に3Dを選択済み', '表示されたキャンバス', '描画準備中の表示', '描画準備完了の表示', '同じピンを確認', 'WebGLコンテキスト消失通知', 'ピン操作可能', '3Dを維持', '概観を維持', '資源上限で解放', '処理中のため解放', '対象変更または解放'],
  save: ['記録の本文を確認', 'テスト編集を入力', '保存中の表示', '保存済みと本文一致'],
  camera: ['3Dを選ぶ操作', '既に3Dを選択済み', 'カメラ切替を操作', 'カメラ切替後の表示', 'WebGLコンテキスト消失通知', '軸の表示が変化', '3Dを維持', '概観を維持', '資源上限で解放', '処理中のため解放', '対象変更または解放'],
  reload: [],
  reopen: ['アプリの読み込み完了', 'プロジェクト画面を確認'],
  check3d: ['3Dを選ぶ操作', '既に3Dを選択済み', '表示されたキャンバス', '描画準備中の表示', '描画準備完了の表示', '操作できるピン', 'WebGLコンテキスト消失通知', 'ピン操作可能'],
  readback: ['同じピンを確認', '記録の本文を確認', '保存済み本文が一致'],
  cleanup: [],
};
export const lifecycle = [
  '画面が非表示になった', '予定外のページ離脱通知', '照合のための再読み込みを要求',
  '再読み込み後に同じ検証を引き継いだ', '後片付けのための再読み込みを要求',
  '検証用コピーの後片付けを開始', '検証用コピーの後片付け完了',
];
export const navigationKinds = { navigate: 'ページ表示', reload: '再読み込み', back_forward: '履歴からの表示' };
export const recoveryCodes = ['orphan-database', 'database-missing', 'database-list', 'absence-history'];
const list = (labels, mask) => Number.isSafeInteger(mask) && mask >= 0 && mask < 2 ** labels.length
  ? labels.filter((_, index) => mask & (1 << index)) : [];
export function addMark(report, slot, signal) {
  const labels = Object.hasOwn(details, report.current) ? details[report.current] : [];
  if (slot < 0 || slot >= maxRows || !Number.isInteger(signal) || signal < 0 || signal >= labels.length) return false;
  const prior = Array.isArray(report.observed) ? report.observed : [];
  const value = prior[slot];
  const mask = Number.isSafeInteger(value) && value >= 0 && value < 2 ** labels.length ? value : 0;
  if (mask & (1 << signal)) return false;
  const data = prior.slice(0, maxRows).map(bitset => Number.isSafeInteger(bitset) && bitset >= 0 && bitset < 8192 ? bitset : 0);
  data[slot] = mask | (1 << signal);
  report.observed = data;
  return true;
}
export function addLifecycle(report, signal) {
  if (!Number.isInteger(signal) || signal < 0 || signal >= lifecycle.length) return false;
  const mask = Number.isSafeInteger(report.life) && report.life >= 0 && report.life < 2 ** lifecycle.length ? report.life : 0;
  if (mask & (1 << signal)) return false;
  report.life = mask | (1 << signal);
  return true;
}
// Ordered numeric IDs. Timing callbacks also run on failure, so these are observations only.
export const restorePhases = [
  ['restore.first.initialize.start', '保存先の初期化'],
  ['metadata.restore.input', '復元元の読み取り'],
  ['metadata.restore.namespace', '保存先の確認'],
  ['metadata.restore.inspect-input', '元の記録と素材の検査'],
  ['metadata.models.fact.representation.executor', '保存したモデルの検査'],
  ['metadata.models.fact.family-envelope.executor', 'モデルの範囲の検査'],
  ['metadata.resume.model-stage', '記録と素材の保存'],
  ['metadata.resume.before-journal-bodies', '履歴記録前の素材照合'],
  ['metadata.resume.journal-stage', '復旧用の履歴の記録'],
  ['metadata.resume.prepared-bodies', '履歴記録後の素材照合'],
  ['metadata.resume.restore-journal', '復旧用の履歴の照合'],
  ['metadata.resume.restore-bodies', '全素材の照合'],
  ['metadata.resume.persist-readback', '記録の読み戻し'],
  ['metadata.resume.publish', '復元内容の確定'],
  ['metadata.resume.published-readback', '確定後の照合'],
  ['restore.first.display.start', '表示の準備'],
  ['restore.first.select.start', '復元先の選択'],
  ['restore.first.adopt.start', 'プロジェクトの切り替え'],
  ['metadata.restore.body-size', '素材の容量確認'],
  ['metadata.restore.body-presence', '保存済み素材の確認'],
];
const duration = ms => Number.isFinite(ms) && ms >= 0 && ms < 86_400_000 ? (ms / 1000).toFixed(2) + ' 秒' : null;

// Append only. Native calls returning are not GPU completion fences.
export const drawPhases = [
  ['bitmap_requested', '画像の展開を開始'], ['bitmap_ready', '画像の展開が完了'],
  ['bitmap_closed', '展開した画像を解放'], ['storage_requested', 'GPUの画像領域を要求'],
  ['storage_returned', 'GPUの領域確保呼び出しから復帰'], ['upload_requested', 'GPUへの画像転送を要求'],
  ['upload_returned', '画像転送の呼び出しから復帰'], ['mipmap_requested', '縮小画像の生成を要求'],
  ['mipmap_returned', '縮小画像の生成呼び出しから復帰'],
  ['graphics_exception', 'GPUへの画像転送処理で例外を検出'],
  ['bitmap_rejected', '画像の展開に失敗'],
  ['float_upload_requested', 'GPUへの浮動小数点データ転送を要求'],
  ['float_upload_returned', '浮動小数点データ転送の呼び出しから復帰'],
  ['out_of_memory', 'WebGL がメモリ不足を通知'],
  ['context_error', 'WebGL が描画環境の消失を通知'],
  ['other_gl_error', 'WebGL が描画エラーを通知'],
];

export function diagnosticReport(report, { stages, reasons, titles, checkpoints, asset, freshNavigation, startError, lastRestore, lastDraw, renderSummary }) {
  // Never serialize a stored object or copy DOM output. Build from finite static labels and validated scalars.
  const known = (map, code, fallback = '') => typeof code === 'string' && Object.hasOwn(map, code) ? map[code] : fallback;
  if (startError && !report) return ['LociView · Safari', '検証を開始できません',
    known(reasons, startError, reasons.error), '観測：実行を開始できませんでした。'].join('\n');
  const revision = knownRevision(report.build);
  const build = revision ? (report.build.startsWith(asset + ' · ') ? asset + ' · ' : '') + revision : '版番号なし';
  const width = /^(\d{2,4}) × \d{2,4}$/.exec(typeof report.size === 'string' ? report.size : '');
  const layout = width ? Number(width[1]) < 680 ? '狭い画面' : '広い画面' : '画面幅未記録';
  const round = [1, 3, 8].includes(report.rounds) ? report.rounds + '回' : '回数未記録';
  const bytes = Number.isSafeInteger(report.backupBytes) && report.backupBytes >= 0 && report.backupBytes < 10 ** 12
    ? '（' + report.backupBytes.toLocaleString('ja-JP') + ' バイト）' : '';
  const source = report.sample === true ? '内蔵サンプル' : 'バックアップ' + bytes;
  const started = Number.isSafeInteger(report.created) && report.created >= 0 && report.created < 4.2e12
    ? new Date(report.created).toISOString().slice(0, 19) + 'Z' : '開始時刻未記録';
  const passed = report.state === 'passed' || report.state === 'warning';
  const phase = known(stages, report.current);
  const result = passed ? '再読み込み後も同じピンに保存した本文が残っています。'
    : (phase ? phase + 'で停止。' : '') + known(reasons, report.reason, reasons.error);
  const detail = recoveryCodes.indexOf(report.recoveryDetail);
  const checkpoint = known(checkpoints, report.checkpoint);
  const lines = ['LociView · Safari', [source, round, started, layout, build].join(' · '),
    startError ? '中断時の最後の保存記録：' + known(reasons, startError, reasons.error) : known(titles, report.state, titles.failed),
    result + warningText(report.warning) + (checkpoint ? '（' + checkpoint + '）' : '')
      + (!passed && report.current === 'check3d' && report.steps?.some(row => row?.[0] === 'readback')
        ? '再開後の記録一覧で保存済みの本文は確認できました。' : '')
      + (!passed && report.reason === 'unmatched' && detail !== -1 ? '［診断 R' + (detail + 1) + '］' : '')
      + (report.previousListing === true ? '一覧に残っていた別の検証データは分けて扱いました。' : ''), '工程：'];
  const steps = Array.isArray(report.steps) ? report.steps.slice(0, maxRows) : [];
  if (phase && steps.length < maxRows) steps.push([report.current, null]);
  const marks = Array.isArray(report.observed) ? report.observed : [];
  for (const [index, row] of steps.entries()) {
    if (!Array.isArray(row) || !known(stages, row[0])) continue;
    const [stage, elapsed] = row;
    const observed = list(known(details, stage, []), marks[index]);
    lines.push(stages[stage] + '  ' + (duration(elapsed)
      ?? ((elapsed === null ? duration(report.stoppedAfter) : null) || '未完了'))
      + (observed.length ? ' ｜観測：' + observed.join('、') : ''));
  }
  if (phase && report.current === 'restore' && lastRestore) lines.push('復元中に最後に観測した処理：' + lastRestore);
  if (phase && lastDraw) lines.push((report.current === 'restore' ? '復元中の画像処理の最終観測：' : '3D準備中に最後に観測した処理：') + lastDraw);
  if (renderSummary) lines.push(renderSummary);
  const events = list(lifecycle, report.life);
  if (events.length) lines.push('ページの観測：' + events.join('、'));
  if (report.dirty === true) lines.push('検証用コピー：後片付けの完了は未確認。');
  if (freshNavigation) lines.push('再表示：引き継ぎなし（' + known(navigationKinds, freshNavigation, '表示方法不明') + '）。');
  lines.push('観測は記録できたものだけです。未記録の操作・ブラウザ終了やメモリの原因は、この結果だけでは判断できません。');
  return lines.join('\n');
}
