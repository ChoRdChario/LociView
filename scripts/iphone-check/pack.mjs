import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Packaging only. Never put these files under public/ or import them from src/.
export async function addSafariCheck(output, desktop) {
  const source = fileURLToPath(new URL('./', import.meta.url));
  if (!(await lstat(source)).isDirectory()) throw Error('Invalid Safari check directory');
  const entry = desktop.match(/<script type="module" crossorigin src="(\/assets\/main-[\w-]{8}\.js)"><\/script>/);
  const style = desktop.match(/<link rel="stylesheet" crossorigin href="\/assets\/main-[\w-]{8}\.css">/);
  const csp = desktop.match(/<meta http-equiv="Content-Security-Policy" content="[^"]+"\s*\/>/);
  if (!entry || !style || !csp) throw Error('Missing Desktop entry, stylesheet or policy');
  const dest = join(output, 'safari-check');
  await mkdir(dest);
  const sources = new Map();
  const hash = createHash('sha256').update(entry[1]).update(style[0]);
  for (const name of ['check.js', 'storage.js', 'exercise.js', 'diagnostics.js', 'execution.js', 'check.css', 'index.html']) {
    const from = join(source, name);
    if (!(await lstat(from)).isFile()) throw Error('Invalid Safari check input');
    const text = (await readFile(from, 'utf8')).replace(/\r\n/g, '\n');
    sources.set(name, text);
    hash.update(name).update(text);
  }
  const stamp = '13-' + hash.digest('hex').slice(0, 16);
  for (const [name, text] of sources) {
    let content = text.replaceAll('__CHECK_VERSION__', stamp);
    if (name.endsWith('.js')) {
      // A cached document must never run a different deployment's modules.
      content = `if (document.querySelector('script[data-desktop]')?.dataset.version !== '${stamp}') {
  (document.getElementById('check-loading') ?? document.getElementById('lv-check')).textContent = '検証ページが更新されました。最新のリンクから開き直してください。';
  throw Error('Safari check version mismatch');
}\n` + content;
    }
    if (name === 'index.html') {
      content = content.replace('<!-- policy -->', csp[0]).replace('<!-- app style -->', style[0])
        .replace('__APP_ENTRY__', entry[1]);
    }
    await writeFile(join(dest, name), content, { flag: 'wx' });
    if (await readFile(join(dest, name), 'utf8') !== content) throw Error('Safari check copy mismatch');
  }
  console.log('Private Safari check added separately at /safari-check/?v=' + stamp);
}
