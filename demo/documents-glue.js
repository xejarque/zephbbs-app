// @ref LLP 1069.010 D1, D2 — documents in place on the web. What the person
// chooses is a FileSystemHandle the page keeps; the app holds only its
// `doc:/<n>/<name>` path and reaches the bytes through `storage.fs` under
// `fs.read doc:/` / `fs.write doc:/` (storage-request.js calls `run`). The
// File System Access API's pickers are the commands of the same names; a
// browser without the open pickers (Safari, Firefox) refuses and fires
// `cancel` (ruled: no fallback to a hidden input's copy), which the app can
// tell from a person's dismissal by `exactPage().canOpenFiles`. Its save
// picker's handle downloads what is written to it instead, as `saveFile`
// does (LLP 1069.010 D2's table; studio diary R31). Under the agent the
// driver's files arrive as bytes and become handles that behave as the
// browser's do.
import { coversPath } from './grant-admission.js';
import { READ_BYTES, RESULT_LIMIT, parseReadRange, storageKey } from './storage-environment.js';
import { applyHoverVerdict, carries, dragEvent, editableFieldAt, evaluateAt, fileInputAt, hasTransferData, offerFromTransfer, stopPreGlueDropGuard } from './drag-in.js';
import { domIntrinsics } from './dom-intrinsics.js';
import { captureLiftForDrop, currentLift, endLift } from './page-drag.js';
import { EARLY_DOCS, collectPasted, pickedRecord, validDocLeaf, validPickedSize } from './load-once.js';
const handles = new Map(); // n → FileSystemHandle
const names = new Map(); // n → the name its path was given (a kept entry's, the name at the choice)
let next = 0;

// A session handle for what the person chose: none when a keeping page has
// no number reserved to give (`numbered` waits for one).
function mint(handle) {
  if (!validDocLeaf(handle?.name)) return null;
  for (const [n, h] of handles) if (h === handle) return `doc:/${n}/${names.get(n) ?? handle.name}`;
  const n = number();
  if (n === undefined) return null;
  handles.set(n, handle); names.set(n, handle.name);
  return `doc:/${n}/${handle.name}`;
}
async function numbered(handle, stillLive = null) {
  if (!validDocLeaf(handle?.name)) return null;
  const live = typeof stillLive === 'function' ? stillLive : null;
  for (;;) {
    if (live && !live()) return null;
    const path = mint(handle);
    if (path || !kept?.loaded) return path ?? mint(handle);
    await reserve();
  }
}

// Documents kept across launches (LLP 1069.010.000 D3–D7). For an app
// granted `doc.keep`, the FileSystemHandle the person chose is kept in
// IndexedDB, as any page may keep one: its identity is the browser's (D4),
// and so is its permission, which a reload may withhold until a press asks
// again (`requestPermission`, D7). The database is the app's storage key's
// (none for a drive without a scratch store), so clearing the site's data
// revokes (D6). Each entry is `<n>`, the name at the choice, its kind, the
// mode the browser gave, when it was last chosen, and the handle. Every
// `<n>` a keeping page gives comes from a counter the database keeps,
// reserved a block at a time in a transaction and never given past its
// block, so no reload and no other tab of the app gives one again (D4).
// Choosing and forgetting hold the app's Web Lock, so tabs take turns.
const KEPT_MOST = 20; // the web has no recents list of its own: this one is bounded too
const BLOCK = 256;
let kept = null;
const request = (r) => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const committed = (tx) => new Promise((ok, no) => { tx.oncomplete = () => ok(); tx.onabort = tx.onerror = () => no(tx.error ?? new DOMException('aborted', 'AbortError')); });
const keepsDocuments = (scope) => !!scope?.entries?.some((e) => e[1] === 'doc.keep');
// Only the browser's own handles can be kept (the agent's and a dropped copy cannot).
const storable = (handle) => typeof FileSystemHandle === 'function' && handle instanceof FileSystemHandle;

/** Keep what the person chooses, for the app `appId` under `scope`, once
 * a page knows both: the kept entries read back, and a block of numbers
 * reserved, before anything here mints. Nothing for an app without
 * `doc.keep`, or a drive with no scratch store. */
function keeping(appId, scope) {
  if (kept !== null || !appId || !keepsDocuments(scope) || typeof indexedDB === 'undefined') return kept?.ready;
  let key = null;
  try { key = storageKey(appId); } catch { /* a drive's store name it refuses */ }
  if (key == null) return;
  const k = kept = { key, records: new Map(), next: 0, end: 0, reserving: null, loaded: false, turn: Promise.resolve() };
  const open = indexedDB.open(`exact-documents:${key}`, 1);
  open.onupgradeneeded = () => { open.result.createObjectStore('kept', { keyPath: 'n' }); open.result.createObjectStore('meta'); };
  k.db = request(open);
  k.ready = k.db.then(refresh).then(reserve).then(() => { k.loaded = true; }, () => {
    // Keeps nothing this page; numbers stay above every one it read back.
    if (kept === k) kept = null;
    next = Math.max(next, ...handles.keys());
  });
  return k.ready;
}
// The entries as the database holds them now (another tab may have kept or forgotten one).
async function refresh() {
  const db = await kept.db, all = await request(db.transaction('kept').objectStore('kept').getAll());
  kept.records = new Map(all.map((r) => [r.n, r]));
  for (const r of all) if (!handles.has(r.n)) { handles.set(r.n, r.handle); names.set(r.n, r.name); }
}
function reserve() {
  const k = kept;
  return k.reserving ??= (async () => {
    const db = await k.db, tx = db.transaction('meta', 'readwrite'), meta = tx.objectStore('meta');
    const from = Math.max((await request(meta.get('next'))) ?? 1, k.next, ...[...k.records.keys()].map((n) => n + 1));
    meta.put(from + BLOCK, 'next');
    await committed(tx);
    k.next = from; k.end = from + BLOCK;
  })().finally(() => { k.reserving = null; });
}
function number() {
  if (!kept?.loaded) return ++next;
  if (kept.end - kept.next < BLOCK / 2) reserve().catch(() => {});
  return kept.next < kept.end ? kept.next++ : undefined;
}
// Who hears the kept list change (`storage.fs.watch('doc:/')`, D5): the JS
// target's answers, and the wasm host's runner (glue.js `keptChanged`).
const listeners = new Set();
const told = () => { for (const f of listeners) f(); globalThis.exact?.keptChanged?.(); };
// `work` in turn with every other choice and forgetting of this app's, in
// this tab and, under the app's Web Lock, in its others.
function inTurn(work) {
  const k = kept, run = () => navigator.locks ? navigator.locks.request(`exact-documents:${k.key}`, work) : work();
  const done = k.turn.then(run, run);
  k.turn = done.catch(() => {});
  return done;
}

/** What the person chose (D3), kept for an app that keeps documents: the
 * entry it already was when chosen again (the browser's `isSameEntry`),
 * now the most recent; else a new one. Its path, or a session handle's
 * when nothing is kept. */
async function choose(handle, stillLive = null) {
  const live = typeof stillLive === 'function' ? stillLive : null;
  await kept?.ready;
  if (live && !live()) return null;
  if (!kept?.loaded || !storable(handle)) return numbered(handle, live);
  return inTurn(async () => {
    await refresh().catch(() => {});
    if (live && !live()) return null;
    let was = null;
    for (const r of kept.records.values()) if (r.kind === handle.kind && await Promise.resolve().then(() => r.handle.isSameEntry(handle)).catch(() => false)) { was = r; break; }
    if (live && !live()) return null;
    const mode = await handle.queryPermission?.({ mode: 'readwrite' }).catch(() => null) === 'granted' ? 'readwrite' : 'read';
    if (live && !live()) return null;
    const allocated = was?.n ?? await numbered(handle, live);
    if (allocated == null) return null;
    const n = typeof allocated === 'number' ? allocated : Number(allocated.split('/')[1]);
    handles.set(n, handle); names.set(n, was?.name ?? handle.name);
    const entry = { n, name: names.get(n), kind: handle.kind, mode, opened: Date.now(), handle };
    try {
      const db = await kept.db, tx = db.transaction('kept', 'readwrite'), store = tx.objectStore('kept');
      store.put(entry);
      // Past the bound the oldest is no longer reopened after a reload; a page that has it open keeps it.
      const older = [...kept.records.values()].filter((r) => r.n !== n).sort((a, b) => b.opened - a.opened).slice(KEPT_MOST - 1);
      for (const r of older) store.delete(r.n);
      await committed(tx);
      for (const r of older) kept.records.delete(r.n);
      kept.records.set(n, entry);
      told();
    } catch { /* not written is not kept */ }
    return `doc:/${n}/${entry.name}`;
  });
}

const notKept = (path) => failure(`document ENOENT: ${path} is not a document this app keeps`, 'ENOENT');
const needsKeep = () => failure('storage: recentDocuments and forgetDocument need the doc.keep grant');
/** `storage.fs.recentDocuments()` (D5): the kept entries, most recent first, without reading them. */
async function recent(scope) {
  if (!keepsDocuments(scope)) throw needsKeep();
  await kept?.ready;
  if (!kept?.loaded) return [];
  await refresh();
  return [...kept.records.values()].sort((a, b) => b.opened - a.opened)
    .map(({ n, name, kind, mode, opened }) => ({ path: `doc:/${n}/${name}`, name, kind, mode, opened }));
}
/** `storage.fs.forgetDocument(path)` (D5): off the list; the page keeps reaching it until it closes. */
async function forget(path, scope) {
  if (!keepsDocuments(scope)) throw needsKeep();
  await kept?.ready;
  if (!kept?.loaded) throw notKept(path);
  const m = /^doc:\/(\d+)\/([^/]+)\/?$/.exec(String(path));
  if (!m || !await drop(Number(m[1]), m[2])) throw notKept(path);
}
// Entry `n`, named `name` (any name when none), off the database: whether it was kept.
async function drop(n, name) {
  return inTurn(async () => {
    await refresh();
    const r = kept.records.get(n);
    if (!r || (name !== undefined && r.name !== name)) return false;
    const db = await kept.db, tx = db.transaction('kept', 'readwrite');
    tx.objectStore('kept').delete(n);
    await committed(tx);
    kept.records.delete(n);
    told();
    return true;
  });
}
/** `requestPermission(id, path, mode)` (D7): the browser asked, inside the
 * press's activation, for the handle `path` names; `answer` hears
 * `granted` or `denied`. A handle with no permission of its own (the
 * agent's, a dropped copy) answers what it has. A number this page has not
 * read back yet is looked up first, outside the press, and so is denied by
 * a browser that needs one. */
function permission(path, mode, answer) {
  const m = /^doc:\/(\d+)(?:\/([^/]+))?/.exec(String(path)), n = m && Number(m[1]);
  const ask = (handle) => {
    if (!handle || (m[2] !== undefined && m[2] !== names.get(n))) return answer('denied');
    const asked = typeof handle.requestPermission === 'function' ? handle.requestPermission({ mode }) : Promise.resolve(handle.queryPermission?.({ mode }) ?? 'granted');
    return asked.then((s) => answer(s === 'granted' ? 'granted' : 'denied'), () => answer('denied'));
  };
  if (!m) return answer('denied');
  return handles.has(n) ? ask(handles.get(n)) : keptHandle(n).then(ask);
}
/** Where a picker opens for `startIn` (LLP 1173 D2), as the browser's
 * picker takes it: a name as is (`screenshots`, Exact's own, as
 * `pictures`); a `doc:` path as the handle it names, walked a folder at a
 * time beneath a chosen folder. A handle this page does not hold is
 * refused into the journal and left out, so the picker opens where the
 * browser would. */
async function startIn(path, name, log) {
  if (path == null) return undefined;
  if (!String(path).startsWith('doc:/')) return path === 'screenshots' ? 'pictures' : path;
  const m = /^doc:\/(\d+)\/([^/]+)((?:\/[^/]+)*)\/?$/.exec(path), n = m && Number(m[1]);
  let handle = m && (handles.get(n) ?? await keptHandle(n));
  if (handle && m[2] !== names.get(n)) handle = null;
  for (const part of m?.[3].split('/').filter(Boolean) ?? []) {
    if (handle?.kind !== 'directory') { handle = null; break; }
    handle = await handle.getDirectoryHandle(part).catch(() => handle.getFileHandle(part)).catch(() => null);
  }
  if (!handle) log(`${name}: startIn: refused: ${path} is not a document this session holds`);
  return handle ?? undefined;
}
// A kept entry another tab kept since this page read the database.
async function keptHandle(n) {
  await kept?.ready;
  if (kept?.loaded && !handles.has(n)) await refresh().catch(() => {});
  return handles.get(n);
}

// One storage operation's failure, coded as every host codes it (kanban
// F28): the DOM's names for the filesystem's (NotFoundError is ENOENT).
const CODES = { NotFoundError: 'ENOENT', TypeMismatchError: 'ENOTDIR', InvalidModificationError: 'ENOTEMPTY' };
function failure(message, code = 'failed') { return Object.assign(new Error(message), { kind: 'Unavailable', code }); }
// A name of the wrong kind at the end of the path: what a native host's
// `read`, `write` or `create_dir_all` says of it.
const MISMATCH = { readFile: 'EISDIR', readRange: 'EISDIR', copyFile: 'EISDIR', writeFile: 'EISDIR', atomicWriteFile: 'EISDIR', appendFile: 'EISDIR', mkdir: 'EEXIST' };
const failed = (op, path, e, last = false) => e?.kind ? e
  : failure(`fs.${op} ${path}: ${e?.message ?? e}`, (last && e?.name === 'TypeMismatchError' && MISMATCH[op]) || (CODES[e?.name] ?? 'failed'));

// Where a `doc:` path leads: `{root}` for the handle's own directory, else
// the handle it names (`entry`) or, for a name that may not exist yet, its
// folder and that name. `.`, `..` and empty segments are refused. With
// `write` (true or false), the browser's permission is checked before
// anything beneath the handle is reached.
async function locate(op, path, create = false, write = undefined) {
  const m = /^doc:\/(\d+)(?:\/(.*))?$/.exec(path), n = m && Number(m[1]), handle = m && (handles.get(n) ?? await keptHandle(n));
  if (!handle) throw failure(`document ENOENT: ${path}: no such document (it was never opened, its page closed, or it is no longer kept)`, 'ENOENT');
  const rest = (m[2] ?? '').replace(/\/$/, ''), parts = rest === '' ? [] : rest.split('/');
  if (parts.some((p) => p === '' || p === '.' || p === '..')) throw failure(`${path}: a document path has no \`.\`, \`..\` or empty segment`);
  const name = names.get(n) ?? handle.name;
  if (!parts.length) return { root: name, handle };
  if (parts[0] !== name) throw failure(`document ENOENT: ${path}: no such document`, 'ENOENT');
  if (write !== undefined) await permitted(op, path, n, handle, write);
  if (parts.length === 1) return { top: handle, entry: handle, n };
  let at = handle;
  try {
    for (const part of parts.slice(1, -1)) {
      if (at.kind !== 'directory') throw new DOMException(part, 'TypeMismatchError');
      at = await at.getDirectoryHandle(part, { create });
    }
    if (at.kind !== 'directory') throw new DOMException(parts.at(-1), 'TypeMismatchError');
  } catch (e) { throw await gone(n, handle, failed(op, path, e)); }
  return { top: handle, folder: at, name: parts.at(-1), n };
}
const entry = (found) => found.entry ?? found.folder.getFileHandle(found.name).catch((e) => e?.name === 'TypeMismatchError' ? found.folder.getDirectoryHandle(found.name) : Promise.reject(e));
// The browser's permission for the chosen handle: a read never prompts; a
// write asks, which the browser grants only inside a press. A kept handle
// after a reload may have none until `requestPermission` (D7): `EACCES`,
// apart from a gone entry's `ENOENT`. The browser's permission is the
// person's answer, so a kept entry chosen for reading that the browser
// now lets the page write is kept as `readwrite` (D3: the app's own grants
// never widen it; the person's answer to the browser does).
async function permitted(op, path, n, top, write) {
  const mode = write ? 'readwrite' : 'read';
  const granted = (await top.queryPermission?.({ mode }).catch(() => 'granted') ?? 'granted') === 'granted'
    || (write && await top.requestPermission?.({ mode }).catch(() => 'denied') === 'granted');
  if (!granted) throw failure(`fs.${op} ${path}: the browser withholds this document's permission; ask again with requestPermission under a press`, 'EACCES');
  const r = write && kept?.records.get(n);
  if (r && r.mode === 'read' && r.handle === top) {
    r.mode = 'readwrite';
    kept.db.then((db) => { db.transaction('kept', 'readwrite').objectStore('kept').put(r); }).catch(() => {});
  }
}
// A failure that found the kept item itself gone: forgotten now, as D4
// forgets a document a read finds gone (its file or folder, not a name
// beneath a folder).
async function gone(n, top, error) {
  if (error?.code !== 'ENOENT' || !kept?.records.has(n)) return error;
  const missing = await (top.kind === 'file' ? top.getFile() : top.entries().next()).then(() => false, (e) => e?.name === 'NotFoundError');
  if (missing) await drop(n).catch(() => {});
  return error;
}
const STAT_DIR = { size: 0, isFile: false, isDirectory: true, modifiedMs: 0 };

/** One `storage.fs` operation on a `doc:` path under `scope` (the app's
 * grants), with the semantics of ibex2's `run_document`, which a native
 * host runs for both languages: `readFile` an ArrayBuffer, `rm` one file
 * or empty folder, `mkdir` with its parents, `rename` and `realpath`
 * refused (a native desktop answers `realpath`), and `copyFile` refused
 * except into an app file (`copyFile` below). A Rust source reaches it through storage-request.js, a
 * TypeScript one through `files`. */
async function operate(op, path, bytes, scope, expect = null, range = null, readLimit = Infinity) {
  const spec = op === 'readRange' ? parseReadRange(range?.position, range?.length, expect != null ? { expect } : undefined) : null;
  if (op === 'copyFile') throw failure('fs.copyFile copies a document only into an app:/ path');
  if (op === 'rename') throw failure('fs.rename is not available on a document; read its bytes and write them');
  // A page has no native path to give (LLP 1069.010 D1, amended 2026-11-04).
  if (op === 'realpath') throw failure(`NotSupportedError: realpath: this host has no native path for a document: ${path}`);
  const write = ['writeFile', 'atomicWriteFile', 'appendFile', 'mkdir', 'rm'].includes(op), grant = write ? 'fs.write' : 'fs.read';
  if (!coversPath(scope, grant, path)) throw failure(`denied: fs.${op} ${path}: needs \`${grant} doc:/\``, 'denied');
  if (op === 'readRange' && spec.length > READ_BYTES) throw failure(RESULT_LIMIT, 'failed');
  // `mkdir` makes the folders above too, as `create_dir_all` does.
  const found = await locate(op, path, op === 'mkdir', write);
  if (found.root !== undefined) {
    if (op === 'readdir') return [found.root];
    if (op === 'stat') return { ...STAT_DIR };
    throw failure(`fs.${op} ${path}: a handle's own directory is read-only`, 'EACCES');
  }
  if (op === 'mkdir' && found.entry && found.entry.kind !== 'directory') throw failure(`fs.mkdir ${path}: it is a file`, 'EEXIST');
  try {
    switch (op) {
      case 'readFile': {
        const h = await entry(found);
        if (h.kind === 'directory') throw failure(`fs.readFile ${path}: it is a folder`, 'EISDIR');
        const file = await h.getFile();
        if (file.size > readLimit) throw failure(RESULT_LIMIT);
        return await file.arrayBuffer();
      }
      case 'readRange': {
        const h = await entry(found);
        if (h.kind === 'directory') throw failure(`fs.readRange ${path}: it is a folder`, 'EISDIR');
        const file = await h.getFile();
        if (spec.expect && (file.lastModified !== spec.expect.modifiedMs || file.size !== spec.expect.size)) {
          throw failure(`document ECHANGED: ${path} changed on disk since it was read`, 'ECHANGED');
        }
        if (spec.length === 0 || spec.position >= file.size) return new ArrayBuffer(0);
        const end = Math.min(file.size, spec.position + spec.length);
        return await file.slice(spec.position, end).arrayBuffer();
      }
      case 'stat': {
        const h = await entry(found);
        if (h.kind === 'directory') return { ...STAT_DIR };
        const file = await h.getFile();
        return { size: file.size, isFile: true, isDirectory: false, modifiedMs: file.lastModified };
      }
      case 'readdir': {
        const h = await entry(found), names = [];
        if (h.kind !== 'directory') throw new DOMException(path, 'TypeMismatchError');
        for await (const [name] of h.entries()) names.push(name);
        return names.sort();
      }
      case 'writeFile': case 'atomicWriteFile': case 'appendFile': {
        // A writable commits on close, which is what makes it atomic here.
        // The chosen folder itself is a folder, as `readFile` says (review B6).
        if (found.entry?.kind === 'directory') throw failure(`fs.${op} ${path}: it is a folder`, 'EISDIR');
        // A write that expects what it read (LLP 1069.010.000 D2a): the
        // writable has no precondition, so the file is compared first.
        if (expect) {
          const now = await (found.entry ?? await found.folder.getFileHandle(found.name)).getFile();
          if (now.lastModified !== expect.modifiedMs || now.size !== expect.size) throw failure(`document ECHANGED: ${path} changed on disk since it was read`, 'ECHANGED');
        }
        const h = found.entry ?? await found.folder.getFileHandle(found.name, { create: true });
        if (h[commit]) return h[commit](bytes, op === 'appendFile');
        const w = await h.createWritable({ keepExistingData: op === 'appendFile' });
        try {
          if (op === 'appendFile') await w.seek((await h.getFile()).size);
          await w.write(bytes); await w.close();
        } catch (e) {
          try { await w.abort?.(); } catch {}
          throw e;
        }
        return null;
      }
      case 'mkdir': {
        if (found.entry) return null;
        await found.folder.getDirectoryHandle(found.name, { create: true }); return null;
      }
      case 'rm': {
        if (found.entry) throw failure(`fs.rm ${path}: the document itself is the person's; remove what is in it`, 'EACCES');
        await found.folder.removeEntry(found.name); return null;
      }
      default: throw failure(`fs.${op} is not available on a document`);
    }
  } catch (e) { throw await gone(found.n, found.top, failed(op, path, e, true)); }
}

/** `copyFile(from, to)` from a document into an app file (LLP 1069.010 D1,
 * ruled 2026-10-26), as ibex2's `copy_document`: `fs.read` on `from`, then
 * `fs` (the app's storage-fs.js file system) admits `to` under `fs.write`
 * before the document is opened, and keeps its File as the app file, so
 * the bytes never pass through JavaScript. */
async function copyFile(from, to, scope, fs) {
  if (!coversPath(scope, 'fs.read', from)) throw failure(`denied: fs.copyFile ${from}: needs \`fs.read doc:/\``, 'denied');
  return fs.copyIn(to, () => documentFile('copyFile', from));
}

/** `compressImage` or `transformImage` (`method`) from a document into an
 * app file (LLP 1069.002 A1.13), as `copyFile` takes one: `fs.read` on
 * `from`, then `fs` admits `to` and the options before the document is
 * opened, and reads its File as a picked entry's. */
async function image(method, from, to, options, scope, fs) {
  if (!coversPath(scope, 'fs.read', from)) throw failure(`denied: fs.${method} ${from}: needs \`fs.read doc:/\``, 'denied');
  return fs[method](from, to, options, () => documentFile(method, from));
}

/** The File of the document `from` names, for `op`, which reads it in the host. */
async function documentFile(op, from) {
  const found = await locate(op, from, false, false);
  if (found.root !== undefined) throw failure(`fs.${op} ${from}: a handle's own directory is read-only`, 'EACCES');
  try {
    const h = await entry(found);
    if (h.kind === 'directory') throw failure(`fs.${op} ${from}: it is a folder`, 'EISDIR');
    return await h.getFile();
  } catch (e) { throw failed(op, from, e, true); }
}

/** A Rust read must fit the reply envelope before we encode it. */
export function readReply(buffer) {
  if (buffer.byteLength > READ_BYTES) throw failure(RESULT_LIMIT);
  const bytes = new Uint8Array(buffer);
  if (bytes.toBase64) return { base64: bytes.toBase64() };
  let text = '';
  for (let i = 0; i < bytes.length; i += 16384) text += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return { base64: btoa(text) };
}

/** A storage request's operation (storage-request.js, a Rust source's). */
async function run(op, args, bytes, scope) {
  const name = op.replace(/^fs\./, '');
  const range = name === 'readRange' ? { position: args.position, length: args.length } : null;
  const value = await operate(name, args.path, bytes, scope, args.expect ?? null, range, READ_BYTES);
  return value instanceof ArrayBuffer ? readReply(value) : value;
}

/** `storage.fs` over documents for a TypeScript source under `scope`:
 * the methods of an app path, the bytes copied at the call. */
function files(scope) {
  const copy = (data) => ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice() : new Uint8Array(ArrayBuffer.prototype.slice.call(data, 0));
  const entries = ['readFile', 'writeFile', 'atomicWriteFile', 'appendFile', 'readdir', 'mkdir', 'rm', 'stat', 'rename', 'copyFile', 'realpath']
    .map((op) => [op, (path, data, options) => {
      const writes = ['writeFile', 'atomicWriteFile', 'appendFile'].includes(op);
      return operate(op, String(path), writes ? copy(data) : null, scope, writes ? options?.expect ?? null : null);
    }]);
  entries.push(['readRange', async (path, position, length, options) => {
    if (typeof path !== 'string') throw new TypeError('storage.fs.readRange(): path must be a string');
    const spec = parseReadRange(position, length, options);
    return operate('readRange', path, null, scope, spec.expect, spec);
  }]);
  return Object.freeze(Object.fromEntries(entries));
}

// Document watches (LLP 1069.010.000 D1, D2): the browser's
// `FileSystemObserver` on the handle a watched path names, one per path and
// scope; each change calls `changed` and the source's answer is asked
// again. A browser without it accepts a watch that never fires, as
// `exactPage().canWatchFiles` says.
const observers = new Map(); // `${recursive} ${path}` -> FileSystemObserver
async function observe(path, recursive, scope, changed) {
  const key = `${recursive} ${path}`;
  if (observers.has(key) || typeof globalThis.FileSystemObserver !== 'function' || !coversPath(scope, 'fs.read', path)) return;
  observers.set(key, null);
  try {
    const found = await locate('watch', path);
    const handle = found.root !== undefined ? found.handle : await entry(found);
    const observer = new globalThis.FileSystemObserver(() => changed());
    await observer.observe(handle, { recursive });
    observers.set(key, observer);
  } catch { observers.delete(key); }
}

// The driver's files as handles the page keeps (LLP 1069.007 D3): a file's
// bytes, a folder's tree, or a name to save to.
// They behave as the File System Access API's do: a name of the other kind
// is TypeMismatchError, a missing one NotFoundError, a non-empty folder
// can't be removed (InvalidModificationError). A file's `lastModified` changes
// only when a write closes, later than the one it replaces, so a write that
// expects what was read (`ECHANGED`) compares with something stable.
const commit = Symbol();
function memoryFile(name, data = new Uint8Array(), download = false) {
  let snapshot = new File([data], name, { lastModified: Date.now() });
  return { kind: 'file', name, async getFile() { return snapshot; },
    [commit](bytes, append) {
      const lastModified = Math.max(Date.now(), snapshot.lastModified + 1);
      snapshot = new File(append ? [snapshot, bytes] : [bytes], name, { lastModified });
      if (download) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(snapshot); a.download = name; a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
      }
      return null;
    },
    async queryPermission() { return 'granted'; } };
}
function memoryFolder(name, files) {
  const children = new Map();
  for (const { path, bytes } of files) {
    const [first, ...rest] = path.split('/');
    if (!rest.length) children.set(first, memoryFile(first, bytes));
    else (children.get(first)?.files ?? children.set(first, { files: [] }).get(first).files).push({ path: rest.join('/'), bytes });
  }
  for (const [n, c] of children) if (c.files) children.set(n, memoryFolder(n, c.files));
  const child = (n, kind, create, make) => {
    const c = children.get(n);
    if (c) { if (c.kind !== kind) throw new DOMException(n, 'TypeMismatchError'); return c; }
    if (!create) throw new DOMException(n, 'NotFoundError');
    children.set(n, make(n)); return children.get(n);
  };
  return { kind: 'directory', name,
    async getFileHandle(n, { create = false } = {}) { return child(n, 'file', create, (m) => memoryFile(m)); },
    async getDirectoryHandle(n, { create = false } = {}) { return child(n, 'directory', create, (m) => memoryFolder(m, [])); },
    async removeEntry(n) {
      const c = children.get(n);
      if (!c) throw new DOMException(n, 'NotFoundError');
      if (c.kind === 'directory') for await (const _ of c.entries()) throw new DOMException(n, 'InvalidModificationError');
      children.delete(n);
    },
    async *entries() { for (const e of [...children]) yield e; },
    async queryPermission() { return 'granted'; } };
}
const bytesOf = (b64) => { const raw = atob(b64 ?? ''), out = new Uint8Array(raw.length); for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i); return out; };
// The driver's files and folders (`{ name, bytes }`, `{ name, files: [{ path, bytes }] }`) as handles.
const fromDriver = (list) => (list ?? []).map((f) => f.files ? memoryFolder(f.name, f.files.map((c) => ({ path: c.path, bytes: bytesOf(c.bytes) }))) : memoryFile(f.name, bytesOf(f.bytes)));

// What a drop or a paste hands over without the File System Access API: a
// File read-only, and a dropped folder's `FileSystemDirectoryEntry`
// (`webkitGetAsEntry`, every engine) as a read-only folder handle.
// `name` and `directory` as read when the item was handed over, so a handle made later reads neither again.
const copied = (file, name = file.name) => ({ kind: 'file', name, async getFile() { return file; }, async queryPermission() { return 'granted'; } });
function entryHandle(entry, name = entry.name, directory = entry.isDirectory) {
  if (!directory) return { kind: 'file', name, getFile: () => new Promise((ok, no) => entry.file(ok, no)), async queryPermission() { return 'granted'; } };
  const list = async () => { const reader = entry.createReader(), out = []; for (;;) { const batch = await new Promise((ok, no) => reader.readEntries(ok, no)); if (!batch.length) return out; out.push(...batch); } };
  const child = async (n, directory) => {
    const found = (await list()).find((e) => e.name === n);
    if (!found) throw new DOMException(n, 'NotFoundError');
    if (found.isDirectory !== directory) throw new DOMException(n, 'TypeMismatchError');
    return entryHandle(found);
  };
  return { kind: 'directory', name,
    async getFileHandle(n, { create = false } = {}) { if (create) throw new DOMException(n, 'NoModificationAllowedError'); return child(n, false); },
    async getDirectoryHandle(n, { create = false } = {}) { if (create) throw new DOMException(n, 'NoModificationAllowedError'); return child(n, true); },
    async *entries() { for (const e of await list()) yield [e.name, entryHandle(e)]; },
    async queryPermission() { return 'granted'; } };
}

// Drags over the elements that hear `dragenter` or `dragleave`, for both
// targets: the chain of those holding the element under the drag, kept from
// the document's own events, so moving between an element's own descendants
// is no leave (what a drop overlay's `currentTarget.contains(
// relatedTarget)` test does, without relying on `relatedTarget`, which
// Safari leaves null). HTML fires the new target's dragenter before the old
// one's dragleave (HTML §6.11.5), so a dragleave at the element last entered
// is the drag leaving the page or cancelled. Once the taker claims the drop,
// the other entered nodes hear their leaves. If delivery fails,
// the taker hears its leave. When nothing takes the drop, a field's included,
// the whole chain hears its leaves (LLP 1094.001 D2). Retirement closes any
// visit still open on the element.
//
// An element that hears `dragover` (LLP 1094.000 D18) is in the chain too, and hears where the drag is at a display
// frame: while a tracked drag is over the page and an element hears `dragover`, the page asks for one animation frame
// at a time, as native scrolling and CSS motion move what is under it outside the glue; the frame finds the chain again
// with `elementFromPoint` at the latest native event's point, and each element in it that hears `dragover` hears its
// record there with the host's answer for it, only when that record differs from the last it heard on this visit. The
// answer comes from the offer each native event saves as it is dispatched (the browser's data store is the event's
// own): what the drag carries and whether its source allows a copy. Every record of a step is taken by the element's
// binding (`capture`) before any handler of that step runs, and is the record the element hears. A release sends no
// waiting `dragover`.
const LAST_DROP_OUTCOME = Symbol.for('exact.lastDropOutcome');
const DROP_RELEASE_ID = Symbol.for('exact.dropReleaseId');
const noteDragFault = () => { const o = globalThis[LAST_DROP_OUTCOME]; if (o) o.faulted = true; };
const setDropOutcome = (next) => {
  if (globalThis[DROP_RELEASE_ID] && globalThis[LAST_DROP_OUTCOME]?.faulted) next.faulted = true;
  return (globalThis[LAST_DROP_OUTCOME] = next);
};
let over = new Map(), last = null, at = null, tracking = false, frame = 0, offer = null, seen = 0, quiet = false, holding = false;
const heard = new WeakMap(), hovering = new Set(), dropZones = new Set(); // hovering: WeakRef to `dragover` nodes; dropZones: WeakRef to `drop` nodes
// Standing bound `dropAccept` refusals journaled once per node + message.
const dropRefused = (globalThis[Symbol.for('exact.dropRefused')] ??= new WeakMap());
let dropLog = () => {};
function logDropRefusal(el, line) {
  let seenLines = dropRefused.get(el);
  if (!seenLines) dropRefused.set(el, seenLines = new Set());
  if (seenLines.has(line)) return;
  seenLines.add(line);
  dropLog(line);
}
// An element still owed a drop or a leave holds a newer drag's `dragenter` (`held`) until its pending releases land
// or the newer drag drops. Otherwise a late end could clear what the newer drag drew. A leave cancels a held enter.
const waiting = new Map(), held = new Set(), retired = new WeakSet();
// The Chrome driver's probe of what a page accepts (agent-drag.mjs) is no drag the hover follows (LLP 1094.000 D18)
const dragged = (ev, lift = currentLift()) => !ev.exactProbe && carries(ev.dataTransfer, lift);
// A native event's point and modifiers, kept for the frames after it
const pointOf = (ev) => ({ clientX: ev.clientX, clientY: ev.clientY, shiftKey: ev.shiftKey, ctrlKey: ev.ctrlKey, altKey: ev.altKey, metaKey: ev.metaKey });
const dragBinding = (el) => el?.exactDrags ?? el?.exactEarlyDrags;
// The event `el` hears at `ev`'s point, its record and `types` taken by its binding at this layout
function taken(el, ev, answer, types = offer?.types ?? []) {
  const e = { ...pointOf(ev), ...(answer ? { exactAnswer: answer } : {}), exactTypes: types };
  e.exactLine = dragBinding(el)?.capture?.(e);
  return e;
}
const dom = () => domIntrinsics();
const hasDropAccept = (el) => dom().hasAttr(el, 'data-dropaccept');
const hasReactiveDrop = (el) => {
  const { hasAttr, getAttr } = dom();
  return hasAttr(el, 'data-dropaccept')
    || hasAttr(el, 'data-dropreject')
    || (hasAttr(el, 'data-springload') && getAttr(el, 'data-springload') !== 'false');
};
function retarget(target, evalResult = null) { return hear(crossings(target, evalResult)); }
const canEnter = (el) => {
  const { isConnectedOf, closestOf } = dom();
  return isConnectedOf(el) && dragBinding(el)?.allowed() && !retired.has(el) && !closestOf(el, '[data-exiting]');
};
// Take the end out of the tracker before dispatch, since a leave can itself retire a view.
function close(visit, e, leave, retiring = false) {
  const el = visit.el;
  if (!el) return;
  visit.el = null;
  visit.claim = null;
  if (visit.leaveAt) {
    const drops = waiting.get(el);
    if (!drops?.delete(visit)) throw new Error('drop: finished a visit with no pending release');
    if (!drops.size) waiting.delete(el);
    visit.leaveAt = null;
  }
  if (!visit.entered) return;
  const binding = dragBinding(el);
  const fire = leave && binding?.kinds.get('dragleave');
  const { isConnectedOf } = dom();
  const connected = retiring && isConnectedOf(el);
  return () => {
    if (fire && (connected || isConnectedOf(el))) return fire(e);
    binding?.retainLeave?.(false);
  };
}
function retireVisit(visit, e, leave) {
  const end = close(visit, e, leave, true);
  // The record belongs to the retiring element's last layout. Run its action
  // after the tree update, which cannot be reentered while it removes the view.
  if (end) queueMicrotask(end);
}
function retireDrags(el) {
  if (retired.has(el)) return;
  retired.add(el);
  const visit = over.get(el);
  over.delete(el);
  held.delete(el);
  heard.delete(el);
  for (const drop of waiting.get(el) ?? []) {
    retireVisit(drop, drop.leaveAt, !drop.claim?.exactDelivered);
  }
  if (visit) retireVisit(visit, visit.entered && taken(el, at, undefined, visit.types), true);
}
// An enter to an element an earlier handler made refuse goes nowhere and owes no leave.
function hear(records) {
  let ranAny = false, threw = false, firstErr;
  // Register pending leaves in `waiting` before running handlers so unmounting an enclosing
  // drop zone during an inner `dragleave` lets `retireDrags` find and queue its owed leave (#2790).
  for (const [kind, visit, e] of records) {
    if (kind !== 'dragleave' || !visit.el || !e || visit.leaveAt) continue;
    let drops = waiting.get(visit.el);
    if (!drops) waiting.set(visit.el, drops = new Set());
    drops.add(visit);
    visit.leaveAt = e;
  }
  for (const [kind, visit, e] of records) {
    const el = visit.el;
    if (!el) continue;
    try {
      if (kind === 'dragleave') {
        const end = close(visit, e, true);
        if (end) { if (end() === false) noteDragFault(); ranAny = true; }
      } else if (canEnter(el)) {
        const binding = dragBinding(el);
        visit.entered = true;
        binding.retainLeave?.(true);
        if (binding.kinds.get(kind)?.(e) === false) noteDragFault();
        ranAny = true;
      } else if (over.get(el) === visit) over.delete(el);
    } catch (err) {
      if (!threw) { threw = true; firstErr = err; }
    }
  }
  if (threw) throw firstErr;
  return ranAny;
}
// The chain under `target` becomes the hover's: the records of the enters and leaves it owes, every one taken before
// any is heard, since a handler may move what the next one measures. A node with `dropAccept` joins the chain iff it
// is the winning `copy` drop owner (LLP 1094.002 D3); nodes without `dropAccept` retain LLP 1094.000 D18 membership.
function crossings(target, evalResult = null, activeOffer = offer) {
  const was = over;
  const currentTypes = activeOffer?.types ?? [];
  const resolved = target ? (evalResult ?? evaluateAt(target, activeOffer, retired, logDropRefusal)) : { owner: null, verdict: 'cancel', rule: null, reject: [] };
  const { parentNodeOf, isConnectedOf } = dom();
  const now = new Map(); // the innermost first, as the DOM's events bubble
  for (let el = target; el; el = parentNodeOf(el)) {
    if (el.exactDrop) noteDropZone(el);
    if (!canEnter(el)) continue;
    if (hasDropAccept(el) && !(resolved.verdict === 'copy' && resolved.owner === el)) continue;
    const visit = was.get(el) ?? { el, entered: false, types: currentTypes };
    visit.types = currentTypes;
    now.set(el, visit);
  }
  over = now;
  const records = [];
  // An element's visit begins as it joins the chain and ends as it leaves it
  for (const [el, visit] of now) {
    if (was.has(el)) continue;
    heard.delete(el);
    if (waiting.has(el)) held.add(el);
    else records.push(['dragenter', visit, taken(el, at, undefined, visit.types)]);
  }
  for (const [el, visit] of was) {
    if (now.has(el)) continue;
    heard.delete(el);
    const leaveTypes = activeOffer ? currentTypes : visit.types;
    visit.types = leaveTypes;
    if (!held.delete(el)) records.push(['dragleave', visit, isConnectedOf(el) ? taken(el, at, undefined, leaveTypes) : null]);
  }
  return records;
}
// A held enter is heard, unless the element has since stopped hearing it (the settled drop's action disabled it or
// made it inert): then the drag is over it no longer, with no leave for an enter it never heard
function released(el, visit) {
  if (canEnter(el)) return [['dragenter', visit, taken(el, at, undefined, visit.types)]];
  over.delete(el);
  return [];
}
// What the drag offers, saved from the native event as it is dispatched
function offered(ev, lift = currentLift()) {
  offer = offerFromTransfer(ev.dataTransfer, lift);
}
// A native event of the tracked drag: its point and its offer kept for the frames after it
function reported(ev, lift = currentLift()) {
  at = pointOf(ev);
  seen = performance.now();
  offered(ev, lift);
}
const trackedDropSet = new WeakSet();
function noteDropZone(el) {
  if (!el || trackedDropSet.has(el)) return;
  trackedDropSet.add(el);
  dropZones.add(new WeakRef(el));
}
// Asks for the next frame's look while a tracked drag is over the page and any mounted node hears `dragover` or
// declares `dropAccept`, `dropReject`, or `springload` (LLP 1094.002 D2 stationary-hover invalidation).
function owe() {
  if (frame || quiet || !(over.size || last)) return;
  const { isConnectedOf } = dom();
  let hears = false;
  for (const ref of hovering) {
    const el = ref.deref();
    if (!el) hovering.delete(ref);
    else hears ||= isConnectedOf(el);
  }
  if (!hears) {
    for (const ref of dropZones) {
      const el = ref.deref();
      if (!el) dropZones.delete(ref);
      else if (isConnectedOf(el) && !retired.has(el) && hasReactiveDrop(el)) { hears = true; break; }
    }
  }
  if (hears) frame = requestAnimationFrame(look);
}
// Called when `dropAccept`, `dropReject`, or `springload` changes dynamically (or mounts) while a drag may be tracked.
function refreshDrag(el = null) {
  if (el) {
    noteDropZone(el);
    ensureTracking();
  }
  owe();
}
// No more frames once the drag has gone
function stop() {
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
}
// The agent's drag step runs one hover frame of its own before it answers (LLP 1094.000 D18)
function hoverNow() {
  stop();
  look();
}
// The agent's drop brings the drag to its point just before the release (agent-drag.mjs): no frame runs between them,
// as the release sends no waiting `dragover`. The driver ends the hold once its release is through, whatever came of
// it, as do the drop, a leave and the drag's end.
function releasing(on = true) {
  quiet = on;
  if (on) stop();
  else owe();
}
// The hover ends with no native event: the page's own drag ended where no leave reached the glue, or Chrome refused the
// driver's release (agent-drag.mjs)
function endHover() {
  quiet = false;
  offer = null;
  if (!last && !over.size) return;
  last = null;
  stop();
  retarget(null);
}
// The agent's drag held over the page, which repeats no native event as a person's does: the hover does not end for
// their silence (`look`) while the driver holds it (agent-drag.mjs)
function holds(on) {
  holding = on;
}
// The frame's look: the chain found again at the latest point, every record taken before any element hears its own,
// and each element checked again before it does. A browser that loses the drag's exit (the element it last entered
// was removed, so its `dragleave` reaches no listener here) sends no more native events: a second without one ends
// the hover.
function look() {
  frame = 0;
  if (!at || !(over.size || last)) return;
  const { isConnectedOf, elementFromPointOf } = dom();
  const lastEl = last?.deref();
  if (!holding && last && !isConnectedOf(lastEl) && performance.now() - seen > 1000) {
    last = null;
    retarget(null);
    offer = null;
    return;
  }
  if (!offer) return;
  // Every record of the frame, its enters', its leaves' and its `dragover`s', is taken before any handler runs; a
  // handler's change is a later frame's. A point no element is under (a window that shrank under it) leaves the
  // chain empty until one is, while the browser's own target tells an exit.
  const hit = elementFromPointOf(document, at.clientX, at.clientY);
  const evalResult = hit ? evaluateAt(hit, offer, retired, logDropRefusal) : { owner: null, verdict: 'cancel', rule: null, reject: [] };
  const crossed = crossings(hit, evalResult);
  const taker = evalResult.verdict === 'copy' ? evalResult.owner : null, point = at, currentTypes = offer?.types ?? [];
  const records = [...over.keys()].filter((el) => !held.has(el) && dragBinding(el)?.kinds.has('dragover')).map((el) => {
    const e = taken(el, point, taker === el ? 'copy' : 'none', currentTypes);
    return [el, e, JSON.stringify([e.exactLine, e.clientX, e.clientY, e.shiftKey, e.ctrlKey, e.altKey, e.metaKey, e.exactAnswer, e.exactTypes])];
  });
  hear(crossed);
  for (const [el, e, record] of records) {
    if (!over.has(el) || held.has(el) || !canEnter(el) || heard.get(el) === record) continue;
    heard.set(el, record);
    if (dragBinding(el)?.kinds.get('dragover')?.(e) === false) noteDragFault();
  }
  owe();
}
const trustedHoverLift = (ev) => (ev.isTrusted !== false && !ev.exactProbe ? currentLift() : null);
const trustedDropLift = (ev) => (ev.isTrusted !== false && !ev.exactProbe ? captureLiftForDrop() : null);

function resumeHover() {
  const { elementFromPointOf } = dom();
  const hit = over.size && at
    ? (elementFromPointOf(document, at.clientX, at.clientY) ?? (typeof document.elementFromPoint === 'function' ? null : last?.deref()))
    : null;
  const owed = over.size && at ? crossings(hit) : [];
  for (const [el, visit] of over) if (!waiting.has(el) && held.delete(el)) owed.push(...released(el, visit));
  hear(owed);
  owe();
}
function ensureTracking() {
  if (tracking) return;
  tracking = true;
  const handoff = stopPreGlueDropGuard(globalThis.document);
  if (handoff) {
    if (handoff.over) {
      for (const [el, visit] of handoff.over) {
        over.set(el, visit);
        if (dragBinding(el)?.kinds.has('dragover')) hovering.add(new WeakRef(el));
      }
    }
    if (handoff.waiting) {
      for (const [el, drops] of handoff.waiting) {
        let dst = waiting.get(el);
        if (!dst) waiting.set(el, dst = new Set());
        for (const d of drops) dst.add(d);
      }
    }
    if (handoff.hovering) for (const ref of handoff.hovering) hovering.add(ref);
    if (handoff.held) for (const el of handoff.held) held.add(el);
    if (handoff.heard) for (const [el, rec] of handoff.heard) heard.set(el, rec);
    if (handoff.last?.ref) last = handoff.last.ref;
    if (handoff.last?.at) { at = handoff.last.at; seen = handoff.seen || performance.now(); }
    if (handoff.last?.offer) offer = handoff.last.offer;
    handoff.waiting = waiting;
    handoff.held = held;
    handoff.resume = resumeHover;
    if (over.size || last) owe();
  }
  document.addEventListener('dragenter', (ev) => {
    const lift = trustedHoverLift(ev);
    const currentOffer = offerFromTransfer(ev.dataTransfer, lift, false, ev.exactProbe ? (ev.exactProbeFiles ?? true) : false);
    if (!currentOffer.items.length) {
      if (hasTransferData(ev.dataTransfer)) {
        const evalResult = evaluateAt(ev.target, currentOffer, retired, logDropRefusal);
        if (evalResult.verdict === 'forbidden') applyHoverVerdict(ev, evalResult);
      }
      return;
    }
    const evalResult = evaluateAt(ev.target, currentOffer, retired, logDropRefusal);
    if (ev.exactProbe) {
      applyHoverVerdict(ev, evalResult);
      return;
    }
    at = pointOf(ev);
    seen = performance.now();
    offer = currentOffer;
    last = new WeakRef(ev.target);
    const enteredAny = retarget(ev.target, evalResult);
    const finalResult = enteredAny ? evaluateAt(ev.target, currentOffer, retired, logDropRefusal) : evalResult;
    applyHoverVerdict(ev, finalResult);
    owe();
  }, true);
  document.addEventListener('dragover', (ev) => {
    const lift = trustedHoverLift(ev);
    const currentOffer = offerFromTransfer(ev.dataTransfer, lift, false, ev.exactProbe ? (ev.exactProbeFiles ?? true) : false);
    if (!currentOffer.items.length) {
      if (hasTransferData(ev.dataTransfer)) {
        const evalResult = evaluateAt(ev.target, currentOffer, retired, logDropRefusal);
        if (evalResult.verdict === 'forbidden') {
          applyHoverVerdict(ev, evalResult);
          if (!ev.exactProbe) setDropOutcome({ hoverVerdict: 'forbidden', dropped: false, claimed: false, tracked: true, pending: null });
        }
      }
      return;
    }
    const evalResult = evaluateAt(ev.target, currentOffer, retired, logDropRefusal);
    if (ev.exactProbe) {
      applyHoverVerdict(ev, evalResult);
      return;
    }
    at = pointOf(ev);
    seen = performance.now();
    offer = currentOffer;
    // A hover ended for a lost exit comes back with the drag's next native event
    let finalResult = evalResult;
    if (!last) {
      last = new WeakRef(ev.target);
      if (retarget(ev.target, evalResult)) finalResult = evaluateAt(ev.target, currentOffer, retired, logDropRefusal);
    }
    applyHoverVerdict(ev, finalResult);
    setDropOutcome({ hoverVerdict: finalResult.verdict, dropped: false, claimed: false, tracked: true, pending: null });
    owe();
  }, true);
  document.addEventListener('dragleave', (ev) => {
    const lift = trustedHoverLift(ev);
    if (!dragged(ev, lift) || ev.target !== last?.deref()) return;
    quiet = false;
    reported(ev, lift);
    last = null;
    stop();
    retarget(null);
    offer = null;
  }, true);
  // A drag of the page's own that ends with no leave heard here (its target removed) ends the hover
  document.addEventListener('dragend', endHover, true);
  document.addEventListener('drop', (ev) => {
    if (ev.exactProbe) return;
    // A drop seen here is recorded as one before anything returns early, so the last hover's verdict never stands for it (LLP 1094.002 D6)
    setDropOutcome({ hoverVerdict: null, dropped: true, claimed: false, tracked: true, pending: null });
    let rawLift = trustedDropLift(ev);
    let dropOffer = offerFromTransfer(ev.dataTransfer, rawLift, true);
    let verifiedLift = dropOffer.localProvenance ? rawLift : null;
    rawLift = null;
    if (!dropOffer.items.length) {
      if (hasTransferData(ev.dataTransfer)) {
        const evalResult = evaluateAt(ev.target, dropOffer, retired, logDropRefusal);
        if (evalResult.verdict === 'forbidden') {
          const dropRecord = setDropOutcome({ hoverVerdict: 'forbidden', dropped: true, claimed: false, tracked: true, pending: null });
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
          if (verifiedLift) { verifiedLift.refusedOnDrop = true; endLift(verifiedLift); verifiedLift = null; }
          ev.preventDefault?.();
          ev.stopPropagation?.();
          endHover();
          if (!dropRecord.faulted) dropRecord.refused = true;
        }
      }
      dropOffer = null;
      offer = null;
      return;
    }
    quiet = false;
    // The release sends no waiting `dragover`. Its target, the target's record and the chain's are taken at its own
    // point before any handler runs; the target takes nothing if a handler below makes it refuse (LLP 1094.000 D18).
    stop();
    at = pointOf(ev);
    seen = performance.now();
    // Do not retain `dropOffer` (which carries `dataTransfer`) in module-level `offer` past release.
    offer = null;
    const evalResult = evaluateAt(ev.target, dropOffer, retired, logDropRefusal);
    if (evalResult.invalidCustomErrors?.length) {
      for (const err of evalResult.invalidCustomErrors) dropLog(err);
    }
    const taker = evalResult.verdict === 'copy' ? evalResult.owner : null;
    ev.exactDropAt = { el: taker, line: taker?.exactDrop.capture?.(ev) };
    const dropMeta = { rule: evalResult.rule, reject: evalResult.reject, types: dropOffer.types, lift: verifiedLift, retireLift: null };
    const retireLift = () => {
      const l = verifiedLift;
      verifiedLift = null;
      dropMeta.lift = null;
      if (l) endLift(l);
    };
    dropMeta.retireLift = retireLift;
    ev.exactDropMeta = dropMeta;
    if (evalResult.verdict === 'forbidden') {
      // Exact-owned refusal at release (LLP 1094.002 D3): synchronously set dropEffect="none" alongside
      // preventDefault/stopPropagation per WHATWG HTML (suppressing native field editing on a refusing own-drop
      // field), dispatch no drop action, and settle leaves. Chromium, Firefox, and WebKit all lock external
      // `dragend.dropEffect` to the final `dragover` regardless of `drop`'s `dropEffect` or `defaultPrevented`;
      // `refusedOnDrop` ensures Exact's own `dragend` action still receives `"none"`.
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
      if (verifiedLift) verifiedLift.refusedOnDrop = true;
      ev.preventDefault?.();
      ev.stopPropagation?.();
    } else if (evalResult.verdict === 'cancel' && evalResult.owner && !evalResult.fieldKeepsNative) {
      // Refused own-source self-drop yields semantic Cancel (no preventDefault), so mark the verified lift
      // refused so Exact's own `dragend` action reports `"none"` instead of inheriting an earlier hover `"copy"`.
      if (verifiedLift) verifiedLift.refusedOnDrop = true;
    }
    const rawRecords = crossings(ev.target, evalResult, dropOffer);
    const offerHasText = dropOffer.items.some((it) => it.has_text);
    const offerFileCount = ev.dataTransfer?.files?.length || dropOffer.items.filter((it) => it.has_file).length;
    dropOffer = null;
    // Any non-owner leave caused by a filtered ancestor yielding to a winning child (or to a native editable field
    // keeping native text insertion), or a child under/within the release leaving because it became disabled/refusing,
    // must not run before the taker or native field handles the drop (LLP 1094.002 D3). Enabled non-filtered
    // descendants left by moving off them keep pre-drop leave order.
    const nativeFileInput = fileInputAt(ev.target);
    const nativeFieldKeeps = !taker && evalResult.verdict === 'cancel'
      && ((Boolean(editableFieldAt(ev.target)) && offerHasText)
        || (Boolean(nativeFileInput) && offerFileCount > 0 && (Boolean(nativeFileInput.multiple) || offerFileCount === 1)));
    // `refused` and `faulted` (a crossing or leave of this release threw or failed to commit, which no driver counts as a refusal) come later
    const dropRecord = setDropOutcome({ hoverVerdict: evalResult.verdict, dropped: true, claimed: nativeFieldKeeps, tracked: true, pending: null });
    const { containsOf } = dom();
    const records = [], deferredLeaves = [];
    for (const rec of rawRecords) {
      const el = rec[1]?.el;
      if (
        rec[0] === 'dragleave'
        && el
        && (
          (taker && el !== taker && (containsOf(el, taker) || containsOf(el, ev.target) || (containsOf(taker, el) && !canEnter(el))))
          || (nativeFieldKeeps && containsOf(el, ev.target))
        )
      ) {
        deferredLeaves.push(rec);
      } else {
        records.push(rec);
      }
    }
    // A held enter comes before the drop of its own drag
    for (const [el, visit] of over) if (held.delete(el)) records.push(...released(el, visit));
    const point = at;
    // Take each leave's record before any handler can change layout. Until the drop is claimed, every node
    // is still owed an end and holds newer enters.
    let pending = [...over.values()];
    for (const visit of pending) {
      const el = visit.el;
      let drops = waiting.get(el);
      if (!drops) waiting.set(el, drops = new Set());
      drops.add(visit);
      if (el === taker) visit.claim = ev;
      visit.leaveAt = taken(el, point, undefined, visit.types);
      heard.delete(el);
    }
    for (const [, visit, leaveAt] of deferredLeaves) {
      const el = visit.el;
      let drops = waiting.get(el);
      if (!drops) waiting.set(el, drops = new Set());
      drops.add(visit);
      visit.leaveAt = leaveAt;
      pending.push(visit);
    }
    last = null; over = new Map();
    let waits = false;
    const finish = (visits, leave) => {
      let threw = false, faulted = false, firstErr;
      for (const visit of visits) {
        const end = close(visit, visit.leaveAt, leave);
        try { if (end?.() === false) faulted = true; } catch (err) { faulted = true; if (!threw) { threw = true; firstErr = err; } }
      }
      if (faulted) dropRecord.faulted = true;
      return threw ? { firstErr } : null;
    };
    // The newer drag may have moved off an element since its enter was held.
    const resume = resumeHover;
    const settle = (leave) => {
      if (!pending) return;
      const leaves = pending;
      pending = null;
      if (!leaves.length || leaves.some(visit => visit.el)) {
        const failed = finish(leaves, leave);
        resume();
        if (failed) { dropRecord.faulted = true; throw failed.firstErr; }
      }
    };
    // An ancestor's leave can disable the taker. Let it claim the native event and read its data first.
    ev.exactRelease = () => {
      if (!pending) return;
      const others = pending.filter(visit => visit.el && visit.el !== taker);
      if (!others.length) return;
      pending = pending.filter(visit => visit.el === taker);
      const leaving = others.map(visit => visit.el);
      const failed = finish(others, true);
      if (leaving.some(el => held.has(el) && !waiting.has(el))) resume();
      if (failed) { dropRecord.faulted = true; throw failed.firstErr; }
    };
    ev.exactLeave = () => settle(true);
    ev.exactWaits = () => {
      waits = true;
      return () => pending !== null && !retired.has(taker);
    };
    ev.exactLands = () => settle(false);
    const refused = evalResult.verdict === 'forbidden' || (evalResult.verdict === 'cancel' && evalResult.owner && !evalResult.fieldKeepsNative);
    let hearThrew = false, hearErr;
    try { hear(records); } catch (err) { hearThrew = true; hearErr = err; dropRecord.faulted = true; }
    if (refused) {
      retireLift();
      try { settle(true); } catch (err) { if (!hearThrew) { hearThrew = true; hearErr = err; } }
      // The release's record says the page refused it only once its leaves went out without faulting (LLP 1094.002 D6)
      if (!hearThrew && !dropRecord.faulted && evalResult.verdict === 'forbidden') dropRecord.refused = true;
    } else {
      // The node that takes the drop marks it as the event reaches it, after this capturing listener
      setTimeout(() => {
        retireLift();
        if (!ev.exactTaken) ev.exactLeave();
        else if (!waits) settle(false);
      });
    }
    if (hearThrew) throw hearErr;
  }, true);
}
/** Registers a `drop` target so the single document-level owner is installed even when no element listens to
 * `dragenter`/`dragover`/`dragleave`, and tracks reactive `dropAccept`/`dropReject` nodes for stationary hover. */
function registerDrop(el) {
  noteDropZone(el);
  ensureTracking();
  owe();
}
/** `allowed()` admits enters and overs. A leave closes a visit even when the element has since become ineligible.
 * `capture(event)` takes the record `fire(event)` reads as `event.exactLine`. The wasm binding retains the leave's
 * scope on enter and discards it if the visit ends without dispatching a leave. */
function hearDrags(el, kind, allowed, fire, capture, retainLeave) {
  const early = el.exactEarlyDrags;
  if (early) {
    delete el.exactEarlyDrags;
    const b = el.exactDrags ??= { kinds: new Map(early.kinds), allowed, capture };
    if (early.retainLeave && !b.retainLeave) b.retainLeave = early.retainLeave;
  }
  (el.exactDrags ??= { kinds: new Map(), allowed, capture }).kinds.set(kind, fire);
  if (retainLeave) el.exactDrags.retainLeave = retainLeave;
  if (el.exactDrop) noteDropZone(el);
  // The first element to hear `dragover` while a drag is over the page starts the frames
  if (kind === 'dragover') { hovering.add(new WeakRef(el)); owe(); }
  ensureTracking();
}

// The manifest's `file_handlers`, the only types a picker offers (D2), each
// labelled with the handler's `name`. The build has taken folders out. A
// manifest that does not load is asked for again at the next use.
let declared;
function types() {
  return declared ??= fetch(new URL('./manifest.json', import.meta.url)).then((r) => {
    if (!r.ok) throw new Error(`manifest.json: HTTP ${r.status}`);
    return r.json();
  }).then((m) => (m.file_handlers ?? []).map((h) => ({ description: h.name, accept: h.accept })))
    .catch((e) => { declared = undefined; throw e; });
}

// Whether a dropped file is of a type the manifest declares, which a drop
// keeps as a document chosen (D3); any other drop, a folder's included, is
// content for the session, as on a Mac.
async function declaredFile(handle) {
  if (handle?.kind !== 'file') return false;
  const name = handle.name.toLowerCase();
  return (await types().catch(() => [])).some((t) => Object.values(t.accept ?? {}).flat().some((suffix) => name.endsWith(suffix)));
}

// Point line matching input-glue.js `dragLine`, used when documents-glue.js loads before input-glue.js on WASM.
function dragLine(el, e) {
  const r = el.getBoundingClientRect(), cs = getComputedStyle(el);
  const sx = el.offsetWidth ? r.width / el.offsetWidth : 1, sy = el.offsetHeight ? r.height / el.offsetHeight : 1;
  const x = (e.clientX - r.left) / (sx || 1) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.paddingLeft);
  const y = (e.clientY - r.top) / (sy || 1) - parseFloat(cs.borderTopWidth) - parseFloat(cs.paddingTop);
  const mods = (e.shiftKey ? 'Shift+' : '') + (e.ctrlKey ? 'Control+' : '') + (e.altKey ? 'Alt+' : '') + (e.metaKey ? 'Meta+' : '');
  return `${x},${y},${e.clientX},${e.clientY},${mods}`;
}

// A pasted item as `collectPasted` read it, with the name it was given
const handleOf = (i) => i.kind === 'driver' ? fromDriver([i.f])[0] : i.kind === 'entry' ? entryHandle(i.entry, i.name, true) : copied(i.file, i.name);
if (globalThis[EARLY_DOCS]) {
  const early = globalThis[EARLY_DOCS];
  delete globalThis[EARLY_DOCS];
  for (const item of early.entries) { handles.set(item.n, handleOf(item)); names.set(item.n, item.name); }
  if (early.next > next) next = early.next;
}

globalThis.exact.documents = {
  mint, run, files, copyFile, image, observe, hearDrags, registerDrop, refreshDrag, retireDrags, hoverNow, releasing, holds, endHover, dragLine, dragEvent, keeping, recent, forget, permission,
  /** `listen` hears the kept list change (`storage.fs.watch('doc:/')`, D5). */
  onList(listen) { listeners.add(listen); },
  /** A paste's files (`clipboardData.files`), each a `[path, name, type, size]` record minted at once,
   * so the action hears them in the paste's own event and `preventDefault()` cancels the field's paste;
   * image data with no file is `image.png`. The driver's stand in. */
  pasted(dt, driver, log = dropLog) {
    if (kept && !kept.loaded) { log('paste: its files came before the page could hold them'); return []; }
    return collectPasted(dt, driver, (item) => mint(handleOf(item)), log);
  },
  install(host) {
    dropLog = host.log ?? (() => {});
    // host: { dispatch(id, kind, payload), generation() (none on the JS target), log(line), openFile(value) }
    // A view id names a view only in the generation that asked: an answer that
    // outlives a restart, which reuses ids, is dropped. `at(g)` is these
    // operations for generation `g`, the one the glue asked in (the module may
    // load after a restart); each takes its `since()` before its first await.
    let pinned;
    const since = () => { const g = pinned ?? host.generation?.(); return (id, kind, payload) => { if (host.generation?.() === g) host.dispatch(id, kind, payload); }; };
    // The files an installed app was launched with (`file_handlers`,
    // `launchQueue`, LLP 1069.010 slice 4), each opened as a document.
    globalThis.launchQueue?.setConsumer(async (params) => {
      for (const handle of params.files ?? []) {
        if (!host.openFile(await choose(handle))) host.log('open-file: refused: this app has no `open-file` field');
      }
    });
    // At once on a page that keeps nothing; a keeping page writes each choice down first.
    const chosen = (dispatch, view, name, found) => {
      if (!found.length) { host.log(`${name}: cancelled`); return dispatch(view, 27, ''); }
      host.log(`${name}: chosen`);
      if (!kept) return dispatch(view, 1, found.map(mint).join('\n'));
      return Promise.all(found.map((h) => choose(h))).then((paths) => dispatch(view, 1, paths.join('\n')));
    };
    const api = {
      /** Files and folders dropped on the page, of any type (the any-file
       * waiver, rules/DEFERRED.md): each handle the browser gave, else a
       * folder's entry, else its File, read-only, returned as `[path, name, type, size]`. */
      async dropped(handles, files, entries = [], stillLive = null) {
        const live = typeof stillLive === 'function' ? stillLive : null;
        await kept?.ready;
        if (live && !live()) return [];
        // Each file is minted alone, so one that cannot be read, its name included, leaves the others
        const minted = await Promise.all(files.map(async (file, i) => {
          let name = '';
          try {
            const handle = handles[i], entry = entries[i];
            name = String((file ?? handle ?? entry)?.name ?? '');
            const folder = handle?.kind === 'directory' || entry?.isDirectory === true;
            // The size and type are read once, checked, and are what the record carries
            let source = file, size = folder ? 0 : file?.size;
            if (!folder && !validPickedSize(size)) {
              source = handle?.getFile ? await handle.getFile() : entry ? await entryHandle(entry).getFile() : null;
              size = source?.size;
            }
            if (!validPickedSize(size)) throw new Error('file size could not be read');
            const type = folder ? '' : String(source?.type ?? '');
            const target = handle ?? (entry ? entryHandle(entry) : copied(source, name));
            if (!validDocLeaf(target?.name)) throw new Error('file has no valid name');
            const isDeclared = !folder && kept?.loaded && handle && await declaredFile(handle);
            if (live && !live()) return null;
            const path = await (isDeclared ? choose(handle, live) : numbered(target, live));
            return path ? pickedRecord(path, { size, type }, folder) : null;
          } catch (err) {
            host.log(`drop: ${name || 'a file'} could not be read: ${err?.message ?? err}`);
            return null;
          }
        }));
        return minted.filter((record) => record != null);
      },
      /** A picker command's ruling `r`: call the browser's picker (the
       * press's activation is still live), then report what was chosen. */
      async show(r, name) {
        const dispatch = since();
        if (!r.present) return dispatch(r.view, 27, '');
        if (name === 'showSaveFilePicker' && typeof globalThis.showSaveFilePicker !== 'function') return chosen(dispatch, r.view, name, [memoryFile(r.suggestedName, undefined, true)]);
        const options = name === 'showSaveFilePicker' ? { suggestedName: r.suggestedName } : name === 'showOpenFilePicker' ? { multiple: r.multiple } : {};
        try {
          // Only the declared types, with no "All files" choice beside them, as the other hosts offer.
          if (name !== 'showDirectoryPicker') { const t = await types(); if (t.length) Object.assign(options, { types: t, excludeAcceptAllOption: true }); }
        } catch (e) { host.log(`${name}: refused: ${e?.message ?? e}`); return dispatch(r.view, 27, ''); }
        const at = await startIn(r.startIn, name, host.log);
        if (at) options.startIn = at;
        try { const found = await globalThis[name](options); await chosen(dispatch, r.view, name, [found].flat()); }
        catch (e) { if (e?.name === 'AbortError') chosen(dispatch, r.view, name, []); else { host.log(`${name}: refused: ${e?.name ?? e}`); dispatch(r.view, 27, ''); } }
      },
      /** `saveFile`'s `startIn` (LLP 1173 D2), as the browser's save picker takes it. */
      startIn: (path, name) => startIn(path, name, host.log),
      /** The agent's answer to a held picker: the driver's files as handles. */
      answer(r, name, files) {
        const dispatch = since();
        if (r.answered === 'cancel') return chosen(dispatch, r.node, name, []);
        return chosen(dispatch, r.node, name, fromDriver(files));
      },
    };
    return { ...api, at: g => pinnedTo(api, g, v => { pinned = v; }) };
  },
};

function pinnedTo(api, g, pin) {
  return Object.fromEntries(Object.entries(api).map(([name, f]) => [name, (...args) => { pin(g); try { return f(...args); } finally { pin(undefined); } }]));
}
