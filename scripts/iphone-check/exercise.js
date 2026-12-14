// Drive the actual controls. No access to a Session, package internals or storage.
const app = document.getElementById('app');
const shown = selector => [...app.querySelectorAll(selector)].filter(el => el.getClientRects().length && el.offsetWidth);
const button = text => shown('button').find(el => !el.disabled && (el.getAttribute('aria-label') || el.textContent.trim()) === text);
const pins = () => shown('.lv-project-stage button[data-caption-id]').filter(el => !el.disabled);
const active = id => pins().find(pin => pin.dataset.captionId === id && pin.getAttribute('aria-pressed') === 'true');
const ready = () => shown('canvas[aria-label="3Dモデルの表示"][aria-busy="false"]')[0];
const body = () => shown('.lv-caption-detail textarea').find(el => !el.disabled && !el.readOnly);
const saveState = () => app.querySelector('.lv-caption-detail [data-save-state]')?.dataset.saveState;
const caption = () => shown('.lv-mobile-pin-card h3, .lv-caption-window[data-active="true"] .lv-caption-window-title')[0];
const project = () => new URL(location.href).searchParams.get('run');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const photoButton = () => shown('.lv-caption-window[data-active="true"] .lv-media-thumbnails button, .lv-caption-detail .lv-media-thumbnails button')
  .find(el => !el.disabled && el.textContent === '画像を表示' && el.hasAttribute('aria-describedby'));
const stage = () => {
  const view = button('3D');
  if (view && view.getAttribute('aria-pressed') !== 'true') view.click();
};
let cancelled = false;
export function cancelExercise() { cancelled = true; }

async function until(lookup, limit = 30000) {
  const start = performance.now();
  do {
    if (cancelled || document.hidden) throw Error('hidden');
    const result = lookup();
    if (result) return result;
    if (button('読み込みを再試行') || button('以前のプロジェクトを開く') && !app.querySelector('.lv-validation-home'))
      throw Error('storage');
    await delay(60);
  } while (performance.now() - start < limit);
  throw Error('timeout');
}

async function openBackup(file) {
  const picker = app.querySelector('input[type="file"][aria-label="ファイルを選択"]');
  const transfer = new DataTransfer();
  transfer.items.add(file);
  picker.files = transfer.files;
  picker.dispatchEvent(new Event('change', { bubbles: true }));
  const action = await until(() => {
    const restore = button('このファイルから再開');
    if (restore) return restore;
    if (app.querySelector('[data-reselect="true"]') || button('新しいプロジェクトに変換') ||
        shown('.lv-validation-status[aria-busy="false"]').length && button('選択を取り消す')) throw Error('format');
    return null;
  }, 180000);
  action.click();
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
  open?.click();
  const text = await until(body);
  if (!open && !active(id) && ready()) throw Error('record');
  return text;
}

async function photograph(id, sample) {
  const text = await openDetails(id);
  if (sample && !text.value.includes('右側に細い傷')) throw Error('record');
  const photo = await until(photoButton);
  photo.click();
  const image = await until(() => shown('dialog.lv-media-viewer[open] img')
    .find(img => img.complete && img.naturalWidth && img.naturalHeight));
  await image.decode();
  if (sample && (image.naturalWidth !== 320 || image.naturalHeight !== 240)) throw Error('image');
}

async function returnToPin(id) {
  (await until(() => button('3Dでピンを見る'))).click();
  await until(() => !app.querySelector('dialog[open]') && ready() && active(id), 120000);
}

async function edit(id, expected) {
  await choosePin(id, false);
  const text = await openDetails(id);
  if (text.value === expected) throw Error('record');
  text.value = expected;
  text.dispatchEvent(new Event('input', { bubbles: true }));
  await until(() => ['pending', 'saving'].includes(saveState()), 3000);
  await until(() => {
    if (saveState() === 'failed') throw Error('save');
    return saveState() === 'saved' && body()?.value === expected;
  }, 90000);
}

async function turnCamera() {
  const axis = await until(() => shown('.lv-project-camera button[data-axis]')
    .find(el => !el.disabled && el.dataset.sign === '1' && el.getAttribute('aria-pressed') === 'false'));
  const geometry = () => shown('.lv-project-camera button[data-axis]').map(el => [el.style.left, el.style.top]).join();
  const before = geometry();
  axis.click();
  await until(() => ready() && axis.getAttribute('aria-pressed') === 'true' && geometry() !== before);
}

export async function exercise({ step, file, resume, entry, report }) {
  const expected = '自動検証 ' + report.nonce;
  if (resume) history.replaceState(null, '', '?run=' + resume.run);
  await step(resume ? 'reopen' : 'load', async () => {
    await import(entry);
    if (!resume) {
      const sample = await until(() => button('サンプルで試す'));
      if (file) await openBackup(file);
      else sample.click();
    }
    await until(() => button('閲覧する'), 240000);
    if (!/^[0-9a-f]{32}$/.test(project()) || resume && project() !== resume.run) throw Error('record');
  });
  await step(resume ? 'check3d' : 'stage', async () => {
    stage();
    await until(() => ready() && pins().length, 120000);
  });
  if (resume) {
    await step('readback', async () => {
      const id = await choosePin(resume.pin, report.sample);
      const text = await openDetails(id);
      if (text.value !== expected || saveState() !== 'saved') throw Error('record');
    });
    return;
  }
  const run = project();
  let pin;
  for (let i = 0; i < report.rounds; i++) {
    await step('photo', async () => {
      pin = await choosePin(pin, report.sample);
      await photograph(pin, report.sample);
    });
    await step('return', () => returnToPin(pin));
  }
  await step('save', () => edit(pin, expected));
  if (project() !== run) throw Error('record');
  await step('camera', async () => {
    stage();
    await until(ready, 120000);
    await turnCamera();
  });
  return { run, pin };
}
