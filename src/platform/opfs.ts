// OPFS (Origin Private File System) 実装 (docs/06 §1)
// ブラウザ実行時の標準ワークスペース。Node/テストでは MemoryFS を使う。
// 注意: appendText は read-modify-write で実装している。op追記は逐次化されるため
// （ProjectStore側で書き込みキューを直列化）、これで整合する。

import type { WorkspaceFS, WorkspaceReadableFile, WorkspaceTextCreation } from './fs';

function isNotFoundError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'NotFoundError';
}

// Avoid the separate native body and EOF callbacks for a bounded small file.
// The snapshot is still read only on demand, with at most one read in flight.
function smallFileStream(file: File): ReadableStream<Uint8Array> {
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (cancelled) return;
      if (bytes.length !== file.size) throw new Error('opfs: short read');
      controller.enqueue(bytes);
      controller.close();
    },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
}

type ReadWalk = Map<string, Promise<FileSystemDirectoryHandle>>;

async function getDir(root: FileSystemDirectoryHandle, path: string, create: boolean, walk?: ReadWalk): Promise<{ dir: FileSystemDirectoryHandle; name: string } | null> {
  const parts = path.split('/').filter((p) => p.length > 0);
  if (parts.length === 0) return null;
  let dir = root, prefix = '';
  for (let i = 0; i < parts.length - 1; i++) {
    try {
      const part = parts[i]!;
      if (walk) prefix += '/' + part;
      let next = walk?.get(prefix);
      if (!next) {
        next = dir.getDirectoryHandle(part, { create });
        walk?.set(prefix, next);
      }
      dir = await next;
    } catch (error) {
      if (!create && isNotFoundError(error)) return null;
      throw error;
    }
  }
  return { dir, name: parts[parts.length - 1]! };
}

export class OpfsFS implements WorkspaceFS {
  private readParentOwner = {};
  private readParentUnsupported = false;
  private startingRead?: ReadWalk;
  private readParentHint?: { root: FileSystemDirectoryHandle; path: string; dir: FileSystemDirectoryHandle };
  private constructor(private readonly root: FileSystemDirectoryHandle) {}

  private discardReadParent(): void { this.startingRead = this.readParentHint = undefined; this.readParentOwner = {}; }

  // Close admission before the first native call. Readers share only their common
  // directory segments, never a file handle, File, or a later operation.
  private locateParent(path: string) {
    const walk = this.startingRead ??= new Map();
    return Promise.resolve().then(() => {
      if (this.startingRead === walk) this.startingRead = undefined;
      return getDir(this.root, path, false, walk);
    });
  }

  private async readFileHandle(path: string): Promise<FileSystemFileHandle | null> {
    const root = this.root, parts = path.split('/').filter(p => p.length > 0);
    if (parts.length < 2 || this.readParentUnsupported || typeof root.resolve !== 'function') { this.discardReadParent(); return this.fileHandle(path, false); }
    const parent = parts.slice(0, -1), key = parent.join('/');
    if (this.readParentHint && (this.readParentHint.root !== root || this.readParentHint.path !== key)) this.discardReadParent();
    const owner = this.readParentOwner, hint = this.readParentHint;
    if (hint?.root === root && hint.path === key) {
      let resolved = false;
      try {
        // resolve compares locators only; getFileHandle still locates/checks the entry afresh.
        const relative = await root.resolve(hint.dir);
        resolved = true;
        if (Array.isArray(relative) && relative.length === parent.length && relative.every((p, i) => p === parent[i]))
          return await hint.dir.getFileHandle(parts[parts.length - 1]!, { create: false });
      } catch (error) {
        if (!resolved && error instanceof DOMException && error.name === 'NotSupportedError') {
          this.readParentUnsupported = true; this.discardReadParent(); return this.fileHandle(path, false);
        }
        if (!isNotFoundError(error)) { this.discardReadParent(); throw error; }
      }
      this.discardReadParent();
    }
    const loc = await this.locateParent(path);
    if (!loc) return null;
    try {
      const file = await loc.dir.getFileHandle(parts[parts.length - 1]!, { create: false });
      if (owner === this.readParentOwner && root === this.root) this.readParentHint = { root, path: key, dir: loc.dir };
      return file;
    } catch (error) { this.discardReadParent(); if (isNotFoundError(error)) return null; throw error; }
  }

  static async isAvailable(): Promise<boolean> {
    try {
      return typeof navigator !== 'undefined' && !!navigator.storage?.getDirectory;
    } catch {
      return false;
    }
  }

  static async open(): Promise<OpfsFS> {
    const root = await navigator.storage.getDirectory();
    return new OpfsFS(root);
  }

  private async fileHandle(path: string, create: boolean): Promise<FileSystemFileHandle | null> {
    if (create) this.discardReadParent();
    const loc = await getDir(this.root, path, create);
    if (!loc) return null;
    try {
      return await loc.dir.getFileHandle(loc.name, { create });
    } catch (error) {
      if (!create && isNotFoundError(error)) return null;
      throw error;
    }
  }

  async readText(path: string): Promise<string | null> {
    const h = await this.readFileHandle(path);
    if (!h) return null;
    return (await h.getFile()).text();
  }

  async writeText(path: string, text: string, creation?:WorkspaceTextCreation): Promise<void> {
    this.discardReadParent();
    if (creation) {
      creation.assertOwned();
      const previous = await this.fileHandle(path, false);
      creation.assertOwned();
      if (previous) throw Error('opfs: fresh text entry already exists');
    }
    const h = await this.fileHandle(path, true);
    if (!h) throw new Error(`opfs: cannot open ${path}`);
    creation?.assertOwned();
    let w: FileSystemWritableFileStream;
    try { w = await h.createWritable(); }
    catch (error) {
      if (creation) try {
        creation.assertOwned();
        const current = await this.fileHandle(path, false);
        creation.assertOwned();
        if (current) {
          const same = await h.isSameEntry(current);
          creation.assertOwned();
          const file = await current.getFile();
          creation.assertOwned();
          if (!same || file.size !== 0) throw Error('opfs: fresh text entry changed; cleanup refused');
          await this.remove(path);
          creation.assertOwned();
        }
      } catch (cleanup) {
        throw new AggregateError([error, cleanup], '管理ファイルの作成と後片付けに失敗しました。再開用データを保持しています。');
      }
      throw error;
    }
    await w.write(text);
    await w.close();
  }

  async appendText(path: string, text: string): Promise<void> {
    await this.appendData(path, text);
  }

  async appendBytes(path: string, data: Uint8Array): Promise<void> {
    await this.appendData(path, new Uint8Array(data));
  }

  private async appendData(path: string, data: string | Uint8Array): Promise<void> {
    const h = await this.fileHandle(path, true);
    if (!h) throw new Error(`opfs: cannot open ${path}`);
    const size = (await h.getFile()).size;
    const w = await h.createWritable({ keepExistingData: true });
    let chunk: string | ArrayBuffer;
    if (typeof data === 'string') {
      chunk = data;
    } else {
      const copy = new Uint8Array(data.length);
      copy.set(data);
      chunk = copy.buffer;
    }
    await w.write({ type: 'write', position: size, data: chunk });
    await w.close();
  }

  async readBytes(path: string): Promise<Uint8Array | null> {
    const h = await this.readFileHandle(path);
    if (!h) return null;
    return new Uint8Array(await (await h.getFile()).arrayBuffer());
  }

  async readBytesFrom(path: string, offset: number): Promise<{ size: number; data: Uint8Array } | null> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('opfs: invalid byte offset');
    const h = await this.readFileHandle(path);
    if (!h) return null;
    const file = await h.getFile();
    return {
      size: file.size,
      data: new Uint8Array(await file.slice(Math.min(offset, file.size)).arrayBuffer()),
    };
  }

  async writeBytes(path: string, data: Uint8Array): Promise<void> {
    const h = await this.fileHandle(path, true);
    if (!h) throw new Error(`opfs: cannot open ${path}`);
    const w = await h.createWritable();
    // ArrayBuffer裏付けのコピーを渡す（SharedArrayBuffer由来ビューを型上排除）
    await w.write(new Uint8Array(data));
    await w.close();
  }

  async readStream(path: string): Promise<WorkspaceReadableFile | null> {
    const h = await this.readFileHandle(path);
    if (!h) return null;
    const file = await h.getFile();
    return {
      size: file.size,
      blob: async () => file,
      stream: mode => mode === 'small-snapshot' && file.size > 0 && file.size <= 1_048_576
        ? smallFileStream(file) : file.stream() as ReadableStream<Uint8Array>,
    };
  }

  async writeStream(path: string, stream: ReadableStream<Uint8Array>): Promise<void> {
    const h = await this.fileHandle(path, true);
    if (!h) throw new Error(`opfs: cannot open ${path}`);
    const writable = await h.createWritable();
    const reader = stream.getReader();
    let pending: Uint8Array<ArrayBuffer> | undefined, used = 0;
    const flush = async () => {
      // WebKit can write an entire backing buffer instead of a short view.
      // Pass only the owned bytes so the independent readback stays exact.
      if (used) { await writable.write(pending!.slice(0, used)); used = 0; }
    };
    try {
      while (true) {
        const result = await reader.read();
        if (result.done) break;
        // Own the complete chunk before a pending write can suspend this loop.
        const bytes = new Uint8Array(result.value);
        if (bytes.length >= 65_536) { await flush(); await writable.write(bytes); }
        else if (bytes.length) {
          pending ??= new Uint8Array(65_536);
          if (bytes.length > pending.length - used) await flush();
          pending.set(bytes, used); used += bytes.length;
          if (used === pending.length) await flush();
        }
      }
      await flush();
      await writable.close();
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // The original sink failure is authoritative.
      }
      try {
        await writable.abort(error);
      } catch {
        // The original write failure is authoritative.
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  async list(prefix: string): Promise<string[]> {
    const out: string[] = [];
    const pending = new Set<Promise<void>>();
    let workers = 0, failed = false, failure: unknown;
    const refuse = (error: unknown) => { if (!failed) { failed = true; failure = error; } };
    const walk = async (dir: FileSystemDirectoryHandle, base: string): Promise<void> => {
      let iter: AsyncIterableIterator<[string, FileSystemHandle]> | undefined, done = false;
      try {
        iter = (dir as unknown as { entries(): AsyncIterableIterator<[string, FileSystemHandle]> }).entries();
        while (!failed) {
          const entry = await iter.next();
          if (entry.done) { done = true; break; }
          if (failed) break;
          const [name, handle] = entry.value, p = base === '' ? name : `${base}/${name}`;
          if (handle.kind === 'directory') {
            // Retain lexical prefix pruning, including partial names.
            const branch = `${p}/`;
            if (prefix.startsWith(branch) || branch.startsWith(prefix)) {
              // On the way to the requested prefix only one subtree can match.
              // Reserve workers for sibling subtrees below it.
              if (workers < 4 && !prefix.startsWith(branch)) start(handle as FileSystemDirectoryHandle, p);
              else await walk(handle as FileSystemDirectoryHandle, p);
            }
          } else if (p.startsWith(prefix)) out.push(p);
        }
      } catch (error) { refuse(error); }
      finally {
        // Drain an owned iterator on a sibling failure too; preserve the first
        // native failure if closing another iterator also fails.
        try { if (!done && iter?.return) await iter.return(); }
        catch (error) { refuse(error); }
      }
    };
    const start = (dir: FileSystemDirectoryHandle, base: string) => {
      workers++;
      const task = walk(dir, base).catch(refuse).finally(() => { workers--; pending.delete(task); });
      pending.add(task);
    };
    // No directory queue/cache: at capacity the current worker descends
    // serially. The bound is shared by this entire list, not each recursion.
    start(this.root, '');
    while (pending.size) await Promise.all([...pending]);
    if (failed) throw failure;
    return out.sort();
  }

  async exists(path: string): Promise<boolean> {
    return (await this.fileHandle(path, false)) !== null;
  }

  async remove(path: string): Promise<void> {
    this.discardReadParent();
    const loc = await getDir(this.root, path, false);
    if (!loc) return;
    try {
      await loc.dir.removeEntry(loc.name);
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      // 存在しない場合は無視
    }
  }
}
