// Failed loads leave the slot reusable; concurrent callers share the same promise.
export function loadOnce(cache, key, load, refused, rawThen = Promise.prototype.then) {
  if (cache[key] != null) return cache[key];
  let loaded;
  try { loaded = load(); } catch (error) { loaded = Promise.reject(error); }
  const pending = rawThen.call(Promise.resolve(loaded), undefined, error => {
    if (cache[key] === pending) cache[key] = null;
    if (refused) return refused(error);
    throw error;
  });
  return cache[key] = pending;
}

// Short bounded backoff for transient network / 5xx errors while loading GPU modules and shaders.
export const RETRY_DELAYS = [250, 500, 1000];

export function markTransient(error) {
  if (error && typeof error === 'object') {
    if (error.transient === undefined) error.transient = true;
    return error;
  }
  return Object.assign(new Error(String(error)), { transient: true });
}

export function httpError(label, status) {
  return Object.assign(new Error(`${label}: HTTP ${status}`), { status });
}

export function isTransientLoadError(error) {
  if (!error || error.code === 'no-adapter' || error.transient === false) return false;
  if (typeof error.status === 'number') return error.status === 408 || error.status === 429 || error.status >= 500;
  return error.transient === true;
}

const MODULE_FETCH_ERROR = /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|load failed|network|connection|fetch|module script/i;
export const isModuleFetchError = error => error instanceof TypeError && MODULE_FETCH_ERROR.test(error.message ?? '');

export async function classifyScriptError(url, error, signal, isLoadError = isModuleFetchError(error), probeTimeoutMs = 1500) {
  if (typeof error?.status === 'number' || error?.transient !== undefined) return error;
  if (!isLoadError) return error;
  if (typeof fetch !== 'function' || !/^https?:/i.test(String(url))) return markTransient(error);
  const ac = typeof AbortController === 'function' ? new AbortController() : null;
  const onAbort = () => ac?.abort(signal.reason);
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = ac && probeTimeoutMs > 0 ? setTimeout(() => ac.abort(), probeTimeoutMs) : null;
  try {
    const probeSignal = ac?.signal ?? signal;
    let res = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: probeSignal });
    if (res.status === 405) {
      res = await fetch(url, { cache: 'no-store', signal: probeSignal });
      ac?.abort();
    }
    if (!res.ok) return httpError(String(url), res.status);
    return markTransient(error);
  } catch (probeErr) {
    if (signal?.aborted) throw signal.reason ?? probeErr;
    return markTransient(error);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export const withTry = (url, attempt) => attempt > 0 ? `${url}${url.includes('?') ? '&' : '?'}try=${attempt}` : url;
export const nextTry = (url, counter, key) => withTry(url, counter[key] = (counter[key] ?? -1) + 1);

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const onAbort = () => { clearTimeout(timer); reject(signal.reason ?? new Error('aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export async function retryTransient(load, {
  delays = RETRY_DELAYS,
  shouldRetry = isTransientLoadError,
  wait = sleep,
  signal,
  canRetry,
} = {}) {
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) throw signal.reason ?? new Error('aborted');
    try { return await load(attempt); }
    catch (error) {
      if (signal?.aborted || attempt >= delays.length || !shouldRetry(error) || (canRetry && !canRetry())) throw error;
      await wait(delays[attempt], signal);
      if (canRetry && !canRetry()) throw error;
    }
  }
}

export const fetchText = (url, label, options) => retryTransient(async () => {
  let response;
  try { response = await fetch(url, options?.signal ? { signal: options.signal } : undefined); }
  catch (error) { throw error instanceof TypeError ? markTransient(error) : error; }
  if (!response.ok) throw httpError(label, response.status);
  if (/\bhtml\b/i.test(response.headers.get('content-type') ?? '')) {
    throw markTransient(new Error(`${label}: unexpected HTML response`));
  }
  try { return await response.text(); }
  catch (error) { throw error instanceof TypeError ? markTransient(error) : error; }
}, options);

// Lazy `module_or_path` getter preserves zero-arg test stubs without issuing an extra fetch,
// while validating HTTP status and captive-portal HTML before handing the Response to wasm-bindgen
// so WebAssembly.instantiateStreaming runs on attempt 0.
export function initWasm(init, url, options) {
  return retryTransient(async () => {
    let fetched = false;
    const fetchWasm = async () => {
      fetched = true;
      let response;
      try { response = await fetch(url, options?.signal ? { signal: options.signal } : undefined); }
      catch (error) { throw error instanceof TypeError ? markTransient(error) : error; }
      if (!response.ok) throw httpError(url.pathname.split('/').pop() || 'wasm', response.status);
      if (/\bhtml\b/i.test(response.headers.get('content-type') ?? '')) {
        throw markTransient(new Error(`${url}: unexpected HTML response`));
      }
      return response;
    };
    try { return await init({ get module_or_path() { return fetchWasm(); } }); }
    catch (error) { throw fetched && error instanceof TypeError ? markTransient(error) : error; }
  }, options);
}

export function armOnline(slot, key, fn) {
  if (slot[key] || typeof addEventListener !== 'function') return;
  const listener = () => { slot[key] = null; fn(); };
  slot[key] = listener;
  addEventListener('online', listener, { once: true });
}

export function clearOnline(slot, key) {
  const listener = slot[key];
  if (!listener) return;
  slot[key] = null;
  if (typeof removeEventListener === 'function') removeEventListener('online', listener);
}

export function watchOnline() {
  let seen = false;
  const listener = () => { seen = true; };
  if (typeof addEventListener === 'function') addEventListener('online', listener, { once: true });
  return {
    seen: () => seen,
    stop() { if (typeof removeEventListener === 'function') removeEventListener('online', listener); },
  };
}

export const EARLY_DOCS = Symbol.for('exact.earlyDocuments');
// Picked's filename MIME table (`runner/src/runner/picker.rs` `MIME_TYPES`), checked in `host/web-js/files.test.js`.
const PICKED_MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', heif: 'image/heif', avif: 'image/avif', tif: 'image/tiff', tiff: 'image/tiff', svg: 'image/svg+xml', bmp: 'image/bmp', ico: 'image/vnd.microsoft.icon', mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg', xhtml: 'application/xhtml+xml', pdf: 'application/pdf', json: 'application/json', md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', html: 'text/html', htm: 'text/html', xml: 'application/xml', log: 'text/plain', csv: 'text/csv', tsv: 'text/tab-separated-values', css: 'text/css', yaml: 'application/yaml', yml: 'application/yaml' };
// A name with a lone surrogate is refused as a native host refuses one that is not UTF-8: no wire carries it whole.
export const validDocLeaf = (name) => typeof name === 'string' && name.length > 0 && name !== '.' && name !== '..' && !name.includes('/') && !name.includes('\0') && !/\p{Cs}/u.test(name);
export const validPickedSize = (n) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
// `[path, name, type, size]` for a minted `path` and the `{ size, type }` read once from its File.
export function pickedRecord(path, { size, type }, folder) {
  const r = path.replace(/^doc:\//, '').replace(/\/$/, ''), name = r.includes('/') ? r.slice(r.lastIndexOf('/') + 1) : '';
  if (folder) return [path, name, '', 0];
  const dot = name.lastIndexOf('.'), ext = dot >= 0 ? name.slice(dot + 1).replace(/[A-Z]/g, (c) => c.toLowerCase()) : '';
  return [path, name, type || (Object.hasOwn(PICKED_MIME, ext) ? PICKED_MIME[ext] : 'application/octet-stream'), size];
}
// A transfer's files: its file items, or `files` where it has no item list. `files` lists only the items that
// have a File (some browsers give a folder none), so an item's File is its own `getAsFile()`, not `files[i]`.
const fileItemsOf = (dt) => dt?.items != null ? [...dt.items].filter((it) => it?.kind === 'file') : [...(dt?.files ?? [])];
export function collectPasted(dt, driver, mintItem, log) {
  const listed = !driver && dt?.items != null;
  return [...(driver ?? fileItemsOf(dt))].map((raw) => {
    let name = '';
    try {
      const file = driver ? null : listed ? raw.getAsFile?.() ?? null : raw;
      const entry = listed ? raw.webkitGetAsEntry?.() ?? null : null;
      const folder = driver ? Boolean(raw?.files) : entry?.isDirectory === true;
      name = String((driver ? raw?.name : folder ? entry?.name : file?.name) ?? '');
      if (!validDocLeaf(name)) throw new Error('file has no valid name');
      const size = folder ? 0 : driver ? atob(raw.bytes ?? '').length : file?.size;
      if (!validPickedSize(size)) throw new Error('file size could not be read');
      const type = folder || driver ? '' : String(file?.type ?? '');
      const path = mintItem(driver ? { kind: 'driver', name, f: raw } : { kind: folder ? 'entry' : 'file', name, file, entry });
      if (!path) throw new Error('handle could not be minted');
      return pickedRecord(path, { size, type }, folder);
    } catch (err) {
      log?.(`paste: ${name || 'a file'} could not be read: ${err?.message ?? err}`);
      return null;
    }
  }).filter(Boolean);
}
export function pasteFiles(dt, driver, text, docs, log, grantSet) {
  if (!driver && !fileItemsOf(dt).length) return [];
  const files = docs?.pasted ? docs.pasted(dt, driver, log)
    : grantSet?.entries?.some((e) => e[1] === 'doc.keep') ? (log?.('paste: its files came before the page could hold them'), [])
    : collectPasted(dt, driver, (item) => {
      const store = (globalThis[EARLY_DOCS] ??= { next: 0, entries: [] }), n = ++store.next;
      store.entries.push({ ...item, n });
      return `doc:/${n}/${item.name}`;
    }, log);
  if (!files.length && !text) { log?.('paste: no file could be opened'); return null; }
  return files;
}
