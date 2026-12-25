import { details, recoveryCodes, restorePhases, drawPhases, renderNotes, compositionModes, knownRevision, warningText } from './diagnostics.js?v=__CHECK_VERSION__';

// Positional IDs are part of the schema. Do not reorder or reinterpret them.
const schema = 'lociview.safari-check.trace/1';
const limit = 192, head = 8, maxTime = 86_400_000, maxDoc = 30;
const events = ['stage_start', 'stage_complete', 'milestone', 'lifecycle', 'internal_error', 'stop', 'external_reopen', 'restore_phase', 'draw_phase', 'restore_image', 'render_note'];
export const drawing = ['stage', 'return', 'camera', 'check3d'];
const metrics = ['decode', 'bitmap_crop', 'drawImage', 'texSubImage2D', 'copyTexSubImage2D', 'generateMipmap', 'fence',
  'getImageData', 'canvas', 'bitmap', 'bytes', 'runs'];
const metricNames = ['展開', '画像分割', '切り出し', '転送', 'GPUコピー', '縮小', '完了待ち',
  '画素読出し', '転送元Canvas', '転送元画像', '転送元画素列', '転送元まとめ読み'];
const stages = ['', 'clean', 'storage', 'load', 'inspect', 'restore', 'stage', 'photo', 'return', 'save',
  'camera', 'reload', 'reopen', 'check3d', 'readback', 'cleanup'];
const phase3d = ['view_requested', 'view_already_selected', 'canvas_visible', 'canvas_busy', 'canvas_ready', 'pin_available', 'webgl_context_lost', 'interactive'];
const residency = ['kept', 'overview', 'budget', 'busy', 'released'];
const marks = {
  clean: ['db_list_received', 'reserved_db_removal_returned', 'reserved_opfs_removal_returned'],
  storage: ['namespace_bound', 'probe_write_closed', 'probe_bytes_equal'],
  load: ['home_ready', 'sample_requested', 'project_controls_ready'],
  inspect: ['home_ready', 'zip_transferred', 'destination_lock_requested', 'list_1', 'list_2', 'list_3_plus', 'restore_control_ready'],
  restore: ['confirm_requested', 'prepare_shown', 'copy_verify_shown', 'record_display_prep_shown', 'selection_adopt_shown', 'project_controls_ready'],
  stage: phase3d, check3d: phase3d,
  photo: ['pin_selected', 'photo_open_requested', 'image_complete', 'image_decode_completed'],
  return: ['return_requested', 'view_already_selected', 'canvas_visible', 'canvas_busy', 'canvas_ready', 'same_pin_visible', 'webgl_context_lost', 'interactive', ...residency],
  save: ['body_control_ready', 'edit_input_sent', 'save_pending_seen', 'body_saved_equal'],
  camera: ['view_requested', 'view_already_selected', 'axis_requested', 'axis_changed', 'webgl_context_lost', 'axis_response', ...residency],
  reopen: ['app_imported', 'project_controls_ready'],
  readback: ['same_pin_selected', 'body_control_ready', 'saved_body_equal'],
};
const life = ['hidden', 'unexpected_pagehide', 'verify_reload_requested', 'verify_handoff_accepted',
  'cleanup_reload_requested', 'cleanup_started', 'cleanup_calls_returned', 'cleanup_handoff_accepted', 'cleanup_rejected',
  'app_storage_verified', 'persisted_pageshow'];
const navigation = ['unknown', 'navigate', 'reload', 'back_forward', 'invalid_handoff'];
const internal = recoveryCodes.map(code => 'restore-' + code);
if (Object.entries(marks).some(([stage, codes]) => codes.length !== details[stage].length))
  throw Error('Trace milestone definition mismatch');

const inRange = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
function readStats(stats) {
  if (!stats) return;
  const valid = {};
  let columns;
  for (const stage of drawing) {
    const phases = stats[stage];
    const length = phases?.[0]?.length;
    if (Array.isArray(phases) && phases.length === 2 && (length === 14 || length === metrics.length * 2) &&
      (!columns || columns === length) && phases.every(row =>
        Array.isArray(row) && row.length === length && row.every(n => inRange(n, maxTime)))) {
      columns = length;
      valid[stage] = phases;
    }
  }
  if (Object.keys(valid).length) return valid;
}

// Count completed calls in memory. Round the accumulated duration, since most
// individual calls are shorter than the precision of the document clock.
export function drawingTimer(trace, stage) {
  if (!trace || !drawing.includes(stage)) return;
  const stats = trace.drawingStats ??= {};
  const elapsed = [0, 1].map(i => metrics.map((_, k) => stats[stage]?.[i][k*2+1] ?? 0));
  return (phase, name, duration) => {
    const index = metrics.indexOf(name);
    if (index < 0) return;
    const rows = stats[stage] ??= elapsed.map(() => Array(metrics.length * 2).fill(0));
    rows[phase][index * 2]++;
    elapsed[phase][index] += duration;
    rows[phase][index * 2 + 1] = Math.round(elapsed[phase][index]);
  };
}
const known = (map, value) => typeof value === 'string' && Object.hasOwn(map, value);
const readRow = (row, reasons) => {
  if (!Array.isArray(row) || row.length !== 5) return;
  const [doc, ms, type, stage, value] = row;
  if (!inRange(doc, maxDoc) || !inRange(ms, maxTime) || !inRange(type, events.length - 1) || !inRange(stage, stages.length - 1)) return;
  const event = events[type], name = stages[stage];
  const valid = event === 'stage_start' || event === 'stage_complete' ? Boolean(stage) && value === null
    : event === 'milestone' ? Object.hasOwn(marks, name) && inRange(value, marks[name].length - 1)
    : event === 'lifecycle' ? inRange(value, life.length - 1)
    : event === 'internal_error' ? internal.includes(value)
    : event === 'stop' ? known(reasons, value)
    : event === 'restore_phase' ? name === 'restore' && inRange(value, restorePhases.length - 1)
    : event === 'restore_image' ? name === 'restore' && inRange(value, drawPhases.length - 1)
    : event === 'draw_phase' ? drawing.includes(name) && inRange(value, drawPhases.length - 1)
    : event === 'render_note' ? drawing.includes(name) && inRange(value, renderNotes.length - 1)
    : inRange(value, navigation.length - 1);
  if (valid) return [doc, ms, type, stage, value];
};
export function readTrace(value, reasons) {
  if (value?.schema !== schema || !Array.isArray(value.rows)) return;
  const rows = [];
  for (const item of value.rows.slice(0, limit)) {
    const row = readRow(item, reasons), last = rows.at(-1);
    if (row && (!last || row[0] >= last[0] && row[1] >= last[1])) rows.push(row);
  }
  const requests = value.restoreImageRequests;
  return { schema, rows, drawingStats: readStats(value.drawingStats), ...(value.drawEventsSampled === true ? {drawEventsSampled: true} : {}), ...(inRange(requests, 1_000_000) ? { restoreImageRequests: requests } : {}),
    dropped: (inRange(value.dropped, 1_000_000) ? value.dropped : 0)
    + Math.max(0, value.rows.length - limit) };
}
export function newTrace() { return { schema, rows: [], dropped: 0, restoreImageRequests: 0 }; }
export function traceClock(trace) {
  if (!trace) return;
  const last = trace.rows.at(-1);
  return { start: performance.now(), ms: last?.[1] ?? 0, doc: (last?.[0] ?? -1) + 1 };
}
export function appendTrace(trace, clock, event, stage, value, reasons) {
  if (!trace || !clock) return trace;
  const last = trace.rows.at(-1);
  const ms = Math.min(maxTime, Math.max(last?.[1] ?? 0, clock.ms + Math.floor(performance.now() - clock.start)));
  const row = readRow([clock.doc, ms, events.indexOf(event), Math.max(0, stages.indexOf(stage)), value], reasons);
  if (!row) return trace;
  // Preserve the initial 3D pass and a complete interrupted step. For later
  // successful redraws only the final native boundary adds new information.
  if (event === 'stage_complete' && drawing.includes(stage) && stage !== 'stage') {
    const start = trace.rows.findLastIndex(item => events[item[2]] === 'stage_start');
    const end = trace.rows.findLastIndex(item => events[item[2]] === 'draw_phase');
    if (end > start) trace = { ...trace, drawEventsSampled: true, rows: trace.rows.filter((item, index) =>
      index <= start || index >= end || events[item[2]] !== 'draw_phase') };
  }
  // Hundreds of photos can be inspected. Keep just the last two complete
  // decode sequences during restore without displacing subsequent 3D events.
  if (event === 'restore_image') {
    if (value === 0 && trace.restoreImageRequests !== undefined) {
      trace = { ...trace, restoreImageRequests: Math.min(1_000_000, trace.restoreImageRequests + 1) };
    }
    const previous = trace.rows.filter(item => item[2] === row[2] && item[3] === row[3]);
    if (previous.length >= 6) trace = { ...trace, rows: trace.rows.filter(item => item !== previous[0]) };
  }
  // Band transfers repeat the same calls. Retain both the first image
  // and the most recent native boundary without evicting earlier stages.
  if (event === 'draw_phase') {
    const previous = trace.rows.filter(item => item[2] === row[2] && item[3] === row[3]);
    if (previous.length >= 24) trace = { ...trace, drawEventsSampled: true, rows: trace.rows.filter(item => item !== previous[8]) };
  }
  const full = trace.rows.length === limit;
  const rows = full ? [...trace.rows.slice(0, head), ...trace.rows.slice(head + 1), row] : [...trace.rows, row];
  return { ...trace, rows, dropped: trace.dropped + Number(full) };
}
export function externalKind(value) { return Math.max(0, navigation.indexOf(value)); }
export function renderSummary(report, reasons) {
  const { rows = [], drawingStats } = readTrace(report?.trace, reasons) ?? {};
  const observed = new Set(), other = new Set();
  const labels = { stage: '初回', return: '写真から復帰', camera: 'カメラ変更', check3d: '再開' };
  for (const row of rows) {
    if (events[row[2]] !== 'render_note') continue;
    const [key, name] = renderNotes[row[4]];
    if (compositionModes.has(key)) observed.add(labels[stages[row[3]]] + ' ' + name);
    else if (key === 'uploadDrained' || key.startsWith('limited_')) other.add(labels[stages[row[3]]] + ' ' + name);
    else other.add(name);
  }
  const composition = observed.size ? '半透明の表示方式　' + [...observed].join(' ／ ') : '';
  const notes = other.size ? '3Dの観測：' + [...other].join('、') : '';
  const times = [];
  for (const [stage, phases] of Object.entries(drawingStats ?? {})) {
    phases.forEach((row, i) => {
      const fields = metricNames.flatMap((name, k) => row[k*2] ? [name + row[k*2] + '回 ' + row[k*2+1] + 'ms'] : []);
      const point = stage === 'camera' ? '軸の応答' : 'ピン操作可能';
      if (fields.length) times.push(labels[stage] + ' ' + point + (i ? '後' : '前') + '　' + fields.join('、'));
    });
  }
  if (times.length) times.push('完了分を開始時点で分け、複数回は合計しています。転送元別の時間は転送の内訳です。完了待ちにはブラウザの待機時間を含み、各時間は重なる場合があります。');
  return { composition, full: [composition, notes, ...times].filter(Boolean).join('\n') };
}
export function lastRestorePhase(report, reasons) {
  const rows = readTrace(report?.trace, reasons)?.rows ?? [];
  const last = rows.findLast(row => events[row[2]] === 'restore_phase');
  if (last) return restorePhases[last[4]][1];
}
export function lastDrawPhase(report, reasons) {
  if (report?.current !== 'restore' && !drawing.includes(report?.current)) return;
  const trace = readTrace(report.trace, reasons);
  const rows = trace?.rows ?? [];
  const kind = report.current === 'restore' ? 'restore_image' : 'draw_phase';
  const last = rows.findLast(row => events[row[2]] === kind || events[row[2]] === 'stage_start');
  if (last && events[last[2]] === kind && stages[last[3]] === report.current) {
    const requests = kind === 'restore_image' && trace.restoreImageRequests;
    return drawPhases[last[4]][1] + (requests ? '（展開要求の観測 ' + requests + ' 回）' : '');
  }
}
export function executionLog(report, { asset, reasons, startError }) {
  const trace = readTrace(report?.trace, reasons);
  const checker = knownRevision(report?.build);
  const build = { module: checker && report.build === asset + ' · ' + checker ? asset : null, checker: checker ?? null };
  const bytes = report?.backupBytes;
  const source = report ? { type: report.sample === true ? 'sample' : 'backup',
    ...(report.sample !== true && inRange(bytes, 1e12) ? { bytes } : {}) } : null;
  const rows = trace?.rows ?? [];
  return JSON.stringify({
    schema, build, source, clock: 'accumulated_observed_document_ms', interDocumentGapMeasured: false,
    captured: Boolean(trace), dropped: trace?.dropped ?? 0, truncated: Boolean(trace?.dropped),
    restoreImageRequests: trace?.restoreImageRequests, drawEventsSampled: trace?.drawEventsSampled,
    drawingStats: trace?.drawingStats, rows, last: rows.at(-1) ?? null,
    outcome: { state: startError ? 'start_failed' : ['running','finishing','passed','warning','stopped','failed'].includes(report?.state) ? report.state : null,
      ...(warningText(report?.warning) ? { warning: report.warning } : {}),
      reason: known(reasons, startError ?? report?.reason) ? (startError ?? report.reason) : null,
      stage: stages.includes(report?.current) ? report.current : null },
    encoding: { columns: ['document_seq', 'elapsed_ms', 'event_id', 'stage_id', 'value'], events, stages, milestones: marks, lifecycle: life, navigation,
      restorePhases: restorePhases.map(([name]) => name), drawPhases: drawPhases.map(([name]) => name),
      drawingStats: trace?.drawingStats && { phases: ['started_before_interactive', 'started_after_interactive'], cameraBoundary: 'axis_response', completedOnly: true, repeatedSteps: 'sum',
        columns: metrics.slice(0, Object.values(trace.drawingStats)[0][0].length / 2).flatMap(name => [name + '_count', name + '_ms']) },
      renderNotes: renderNotes.map(([name]) => name) },
  });
}
