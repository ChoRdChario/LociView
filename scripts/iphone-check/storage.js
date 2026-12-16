// This module runs only in the private check document, before the Desktop entry.
// No ordinary storage handles or object prototypes are modified in other tabs.
const folder = 'lociview-safari-check-v1';
const prefix = folder + ':';
const lockName = prefix + 'owner';

export function withOwner(action) {
  return navigator.locks.request(lockName, { ifAvailable: true }, lock => {
    if (!lock) throw Error('occupied');
    return action();
  });
}

function removeDatabase(name) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(name);
    request.onsuccess = () => resolve();
    // A blocked deletion is still pending. Keep the lease until it settles or
    // the check document is retired, never transfer the folder to a new run.
    request.onerror = () => reject(Error('cleanup'));
  });
}

// Only in a fresh document, never while this document has mounted the app.
export async function clearCheck(note = () => {}) {
  const root = await navigator.storage.getDirectory();
  const entries = await indexedDB.databases();
  note(0);
  for (const { name } of entries) {
    if (name?.startsWith(prefix)) await removeDatabase(name);
  }
  note(1);
  try { await root.removeEntry(folder, { recursive: true }); }
  catch (error) { if (error.name !== 'NotFoundError') throw error; }
  note(2);
}

function bind(object, key, value) {
  try { Object.defineProperty(object, key, { value, configurable: false, writable: false }); }
  catch { throw Error('isolation'); }
  if (object[key] !== value) throw Error('isolation');
}

export async function isolate(resume, nonce, inspection) {
  if (!/^[a-f0-9-]{36}$/.test(nonce)) throw Error('isolation');
  const browser = window.navigator, storage = browser.storage, locks = browser.locks, databases = window.indexedDB;
  const root = await storage.getDirectory();
  // The reserved parent is the existing cleanup boundary, not an app workspace.
  // Match the OPFS generation to the already validated IndexedDB nonce.
  const parent = await root.getDirectoryHandle(folder, { create: !resume });
  if (parent.name !== folder) throw Error('isolation');
  const name = 'run-' + nonce;
  if (!resume) {
    try { await parent.getDirectoryHandle(name); throw Error('isolation'); }
    catch (error) { if (error?.name !== 'NotFoundError') throw error; }
  }
  const directory = await parent.getDirectoryHandle(name, { create: !resume });
  if (directory.name !== name) throw Error('isolation');
  if (!resume) {
    const entries = directory.entries();
    try { if (!(await entries.next()).done) throw Error('isolation'); }
    finally { if (entries.return) await entries.return(); }
  }
  // A delayed listing of a previous copy of the same backup must not make
  // it a restore target. Reload keeps this run's nonce. Cleanup still owns
  // every check database, including names from older builds.
  const runPrefix = prefix + nonce + ':';
  // Pin the document's entry points, not methods on transient native wrappers.
  // Desktop obtains its own references after asynchronous module initialization.
  let opened = false;
  const scopedStorage = Object.freeze({
    getDirectory: async () => { opened = true; return directory; },
    estimate: typeof storage.estimate === 'function' ? storage.estimate.bind(storage) : undefined,
  });
  const scopedLocks = Object.freeze({
    request(name, ...options) {
      if (inspection?.active) { inspection.requested = true; inspection.note(2); }
      return locks.request(prefix + name, ...options);
    },
  });
  bind(window, 'navigator', browser);
  bind(browser, 'storage', scopedStorage);
  bind(browser, 'locks', scopedLocks);
  const settings = new Map();
  bind(window, 'localStorage', {
    getItem: key => settings.get(key) ?? null,
    setItem: (key, value) => settings.set(key, String(value)),
  });
  const scopedDatabases = Object.freeze({
    databases: async () => {
      let entries;
      try { entries = await databases.databases(); }
      catch (error) {
        if (inspection?.active) inspection.listFailed = true;
        throw error;
      }
      if (inspection?.active && inspection.requested) {
        inspection.lists++;
        inspection.note(Math.min(inspection.lists, 3) + 2);
        if (entries.some(db => db.name?.startsWith(prefix) && !db.name.startsWith(runPrefix)))
          inspection.previous = true;
      }
      return entries.filter(db => db.name?.startsWith(runPrefix))
        .map(db => ({ name: db.name.slice(runPrefix.length), version: db.version }));
    },
    open: (name, ...options) => databases.open(runPrefix + name, ...options),
    cmp: databases.cmp.bind(databases),
  });
  bind(window, 'indexedDB', scopedDatabases);
  // Probe the handle directly. Only a subsequent request by the application
  // may satisfy the mount check; the probe itself must not count.
  return {
    directory,
    verify() {
      if (!opened || navigator !== browser || navigator.storage !== scopedStorage ||
          navigator.locks !== scopedLocks || indexedDB !== scopedDatabases) throw Error('isolation');
    },
  };
}

export async function probe(directory, note) {
  const file = await directory.getFileHandle('readback', { create: true });
  const text = '{"item":"サンプル"}';
  const writer = await file.createWritable();
  await writer.write(text);
  await writer.close();
  note(1);
  const expected = new TextEncoder().encode(text);
  const actual = new Uint8Array(await (await file.getFile()).arrayBuffer());
  if (actual.length === 0) throw Error('empty');
  if (actual.length !== expected.length || !actual.every((v, i) => v === expected[i])) throw Error('bytes');
  note(2);
  await directory.removeEntry('readback');
}
