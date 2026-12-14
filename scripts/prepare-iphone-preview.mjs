import { createHash } from 'node:crypto';
import { copyFile, lstat, mkdir, readFile, readdir, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const source = resolve(root, 'desktop-dist');
const output = resolve(root, 'iphone-preview-dist');
const flags = process.argv.slice(2);
if (flags.length && (flags.length !== 1 || flags[0] !== '--safari-check')) throw Error('Unknown preview option');
if (!output.startsWith(root + sep) || basename(output) !== 'iphone-preview-dist') {
  throw Error('Refusing to clean an unexpected preview directory');
}

const hash = '[A-Za-z0-9_-]{8}';
const roles = [
  { name: 'entry', pattern: /^index\.html$/, count: 1 },
  { name: 'combined notices', pattern: /^third-party\/THIRD_PARTY_NOTICES\.txt$/, count: 1 },
  { name: 'app styles', pattern: new RegExp(`^assets/app-${hash}\\.css$`), count: 1 },
  { name: 'app modules', pattern: new RegExp(`^assets/app-${hash}\\.js$`), count: 2 },
  { name: 'automerge', pattern: new RegExp(`^assets/automerge-${hash}\\.wasm$`), count: 1 },
  { name: 'desktop styles', pattern: new RegExp(`^assets/desktopEntry-${hash}\\.css$`), count: 1 },
  { name: 'desktop entry', pattern: new RegExp(`^assets/desktopEntry-${hash}\\.js$`), count: 1 },
  ...['dialogs', 'frozenV1Conversion', 'gsRender', 'locimyuConversion', 'packageExchange'].map(name =>
    ({ name, pattern: new RegExp(`^assets/${name}-${hash}\\.js$`), count: 1 })),
  { name: 'sample panel', pattern: new RegExp(`^assets/home-sample-panel-${hash}\\.png$`), count: 1 },
  { name: 'main styles', pattern: new RegExp(`^assets/main-${hash}\\.css$`), count: 1 },
  { name: 'main module', pattern: new RegExp(`^assets/main-${hash}\\.js$`), count: 1 },
  { name: 'GS renderer', pattern: /^assets\/native-gs-spark-2\.1\.0-three-0\.186\.0\.js$/, count: 1 },
  { name: 'Three vendor', pattern: /^assets\/three-vendor-0\.186\.0\.js$/, count: 1 },
  { name: 'license', pattern: /^third-party\/gaussian-splat-lite-1\.4\.3\/LICENSE$/, count: 1 },
  { name: 'notice', pattern: /^third-party\/gaussian-splat-lite-1\.4\.3\/NOTICE$/, count: 1 },
  { name: 'third-party licenses', pattern: /^third-party\/gaussian-splat-lite-1\.4\.3\/THIRD_PARTY_LICENSES\.md$/, count: 1 },
];
const files = [];
async function inspect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    const name = relative(source, path).split(sep).join('/');
    if (entry.isSymbolicLink()) throw Error(`Preview source contains a link: ${name}`);
    if (entry.isDirectory()) { await inspect(path); continue; }
    if (!entry.isFile()) throw Error(`Unexpected preview source entry: ${name}`);
    if (name.endsWith('.map')) continue;
    const role = roles.find(candidate => candidate.pattern.test(name));
    if (!role) throw Error(`Unexpected preview source file: ${name}`);
    files.push({ path, name, role: role.name });
  }
}
if (!(await lstat(source)).isDirectory()) throw Error('Desktop build is missing');
await inspect(source);
for (const role of roles) {
  const actual = files.filter(file => file.role === role.name).length;
  if (actual !== role.count) throw Error(`Preview role ${role.name}: expected ${role.count}, found ${actual}`);
}
const index = (await readFile(join(source, 'index.html'))).toString('utf8');
if (!/src="\/assets\/[^\"]+\.js"/.test(index) ||
    /rel="manifest"|src="\/src\/|serviceWorker/i.test(index)) {
  throw Error('Desktop entry is not the expected static app');
}
try {
  if ((await lstat(output)).isSymbolicLink()) throw Error('Preview output is a link');
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
await rm(output, { recursive: true, force: true });
let bytes = 0;
for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
  const destination = join(output, file.name);
  await mkdir(dirname(destination), { recursive: true });
  await copyFile(file.path, destination);
  const original = await readFile(file.path), copied = await readFile(destination);
  const digest = data => createHash('sha256').update(data).digest('hex');
  if (digest(original) !== digest(copied)) throw Error(`Preview copy mismatch: ${file.name}`);
  bytes += copied.byteLength;
}
console.log(`Private iPhone preview: ${files.length} files, ${bytes} bytes; maps and unrelated files excluded.`);
if (flags.includes('--safari-check')) {
  const { addSafariCheck } = await import('./iphone-check/pack.mjs');
  await addSafariCheck(output, index);
}
