import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';

export const candidateCsp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; script-src-attr 'none'; style-src 'self'; style-src-attr 'none'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; manifest-src 'self'";
export const noticePath = 'third-party/THIRD_PARTY_NOTICES.txt';

// Reviewed versions actually distributed by the candidate graphs, not all build tools.
const packages: Record<string, [version: string, file?: string]> = {
  '@automerge/automerge': ['3.4.1'],
  '@automerge/automerge-repo': ['2.5.6'],
  '@automerge/automerge-repo-storage-indexeddb': ['2.5.6'],
  '@noble/hashes': ['1.8.0'],
  '@sparkjsdev/spark': ['2.1.0'],
  '@zip.js/zip.js': ['2.8.31'],
  'base-x': ['4.0.1', 'LICENSE.md'],
  bs58: ['5.0.0'], bs58check: ['3.0.1'], 'cbor-x': ['1.6.6'],
  debug: ['4.4.3'], eventemitter3: ['5.0.4'], 'fast-sha256': ['1.3.0'],
  'gaussian-splat-lite': ['1.4.3'], ms: ['2.1.3', 'license.md'],
  three: ['0.186.0'], 'three-compat-180': ['0.180.0'], uuid: ['11.1.1', 'LICENSE.md'],
  xstate: ['5.32.6'],
  'workbox-core': ['7.4.1'], 'workbox-precaching': ['7.4.1'],
  'workbox-routing': ['7.4.1'], 'workbox-strategies': ['7.4.1'],
};
const workerPackages = Object.keys(packages).filter(name => name.startsWith('workbox-'));
const gslFiles = ['LICENSE', 'NOTICE', 'THIRD_PARTY_LICENSES.md'];

export function bundledPackage(id: string): { name: string; directory: string } | undefined {
  const path = id.replaceAll('\\', '/'), marker = '/node_modules/';
  const start = path.lastIndexOf(marker);
  if (start < 0) return undefined;
  const tail = path.slice(start + marker.length).split('/');
  const name = tail.slice(0, tail[0]!.startsWith('@') ? 2 : 1).join('/');
  return { name, directory: path.slice(0, start + marker.length).replace(/^\0/, '') + name };
}

function packageNotice(name: string, directory: string): string {
  const entry = packages[name];
  if (!entry) throw Error(`Unreviewed distributed package: ${name}`);
  const metadata = JSON.parse(readFileSync(resolve(directory, 'package.json'), 'utf8'));
  if (metadata.version !== entry[0]) throw Error(`Unreviewed distributed version: ${name}@${metadata.version}`);
  const text = readFileSync(resolve(directory, entry[1] ?? 'LICENSE'), 'utf8');
  if (!text.trim()) throw Error(`Missing license text: ${name}`);
  return `\n=== ${name}@${metadata.version} (${metadata.license}) ===\n\n${text.trim()}\n`;
}

/** The worker is a separate Rollup graph; never infer its packages from app chunks. */
export function candidateWorkerNotices(): Plugin {
  return {
    name: 'lociview-worker-notice-check',
    generateBundle(_options, bundle) {
      const names = new Set<string>();
      for (const output of Object.values(bundle)) if (output.type === 'chunk') {
        for (const id of Object.keys(output.modules)) {
          const owner = bundledPackage(id);
          if (owner) { packageNotice(owner.name, owner.directory); names.add(owner.name); }
        }
      }
      if ([...names].sort().join() !== [...workerPackages].sort().join()) {
        throw Error(`Offline worker notice set changed: ${[...names].sort().join(', ')}`);
      }
    },
  };
}

export function candidateDelivery(offline: boolean): Plugin {
  return {
    name: 'lociview-candidate-delivery',
    transformIndexHtml: {
      order: 'post',
      handler(html) {
        if (!/<meta charset="UTF-8"\s*\/?\s*>/i.test(html)) throw Error('Candidate charset marker missing');
        return html.replace(/(<meta charset="UTF-8"\s*\/?\s*>)/i,
          `$1\n    <meta http-equiv="Content-Security-Policy" content="${candidateCsp}" />`);
      },
    },
    generateBundle(_options, bundle) {
      const owners = new Map<string, string>();
      for (const output of Object.values(bundle)) if (output.type === 'chunk') {
        for (const id of Object.keys(output.modules)) {
          const owner = bundledPackage(id);
          if (owner) {
            const previous = owners.get(owner.name);
            if (previous && previous !== owner.directory) throw Error(`Multiple distributed locations: ${owner.name}`);
            owners.set(owner.name, owner.directory);
          }
        }
      }
      // The worker check above validates this exact set during its subsequent build.
      if (offline) for (const name of workerPackages) owners.set(name, resolve('node_modules', name));
      let text = 'LociView — Third-party software notices\n\nThese notices describe third-party software, not a license grant for LociView.\n';
      for (const [name, directory] of [...owners].sort(([a], [b]) => a.localeCompare(b, 'en'))) {
        text += packageNotice(name, directory);
        if (name === 'gaussian-splat-lite') for (const file of gslFiles.slice(1)) {
          text += `\n--- gaussian-splat-lite/${file} ---\n\n${readFileSync(resolve(directory, file), 'utf8').trim()}\n`;
        }
        if (name === '@automerge/automerge') {
          text += '\nCopyright 2017–present, the Automerge contributors.\n';
          text += readFileSync(resolve('scripts/notices/automerge-text-diff.txt'), 'utf8');
        }
        if (name === '@sparkjsdev/spark') text += readFileSync(resolve('scripts/notices/spark-embedded.txt'), 'utf8');
      }
      this.emitFile({ type: 'asset', fileName: noticePath, source: text });
    },
  };
}
