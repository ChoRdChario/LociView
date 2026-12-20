import type { ProjectWorkspaceFS } from '../platform/fs';
import { fail } from '../projectMetadata/format';
import { runBoundedWorkers, withMetadataRead } from '../projectMetadata/persistence';
import { PACKAGE_LIMITS as L } from './contract';

/** One pure size observation; callers await its closing audit before any mutation. */
export function assertOutputSpace(original: ProjectWorkspaceFS, prefix: string, additional: number,
  history?: { check(paths: readonly string[]): ReadonlyMap<string, number> }): Promise<void> {
  return withMetadataRead(original, undefined, async ({ fs }) => {
    const paths = await fs.list(prefix); if (paths.length > L.entryCount) return fail('output-space-budget');
    const charged = history?.check(paths);
    const sizes = new Array<number | null>(paths.length);
    await runBoundedWorkers(paths, 4, async (path, index) => {
      const known = charged?.get(path);
      if (known !== undefined) {
        sizes[index] = Number.isSafeInteger(known) && known >= 0 ? known : null;
        return;
      }
      const file = await fs.readStream(path);
      sizes[index] = file && Number.isSafeInteger(file.size) && file.size >= 0 ? file.size : null;
    });
    let total = additional + L.baseEvidenceBytes;
    for (const size of sizes) {
      if (size === null) return fail('output-space-read');
      total += size; if (total > 2_147_483_648 - 16_777_216) fail('output-space-budget');
    }
  });
}
