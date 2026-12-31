// A module realm's storage namespace and host primitives, captured before a
// module Worker hardens its globals. The I/O adapters load on first use.
const AGENT_ADMITTED = false; // false in a release, as the release gate writes it (agent-gate.mjs, LLP 1069.007 D2)
export const directories = Object.freeze({ data: 'app:/data', cache: 'app:/cache', temporary: 'app:/tmp' });
// Code from a string runs on no host a data module runs on: Hermes compiles none, and throws `SyntaxError: Parsing
// source code unsupported` at the call. The realm's `Function` and `eval` throw that too, so a package's guarded probe
// (zod's `allowsEval`) takes its fallback as it does on Hermes; `x instanceof Function`, `Function.prototype` and its
// `call`, `apply` and `bind` are the realm's. The constructor a function's own `constructor` names is still the
// realm's, as LLP 1027 D5 records. Before the module loads, and after whatever of the realm's own runs a string
// (module-worker.js's `evaluate`) has taken `eval`. As host/web-js/ts-fetch.js does for the JS target.
export function refuseCodeFromStrings(realm) {
  const refuse = () => { throw new realm.SyntaxError('Parsing source code unsupported: a data source runs no code from a string (Function, eval), as on Hermes'); };
  // Made here, in the page's realm, so each is given the module realm's `Function.prototype` as its own prototype too:
  // `Function instanceof Function` and `eval instanceof Function` hold there, as they did.
  const prototype = realm.Function.prototype;
  const NoFunction = Object.setPrototypeOf(Object.defineProperties(function Function(body) { return refuse(body); }, { prototype: { value: prototype } }), prototype);
  // A method, since no function may be named `eval` in strict code; as `eval`, not a constructor.
  const noEval = Object.setPrototypeOf({ eval(source) { return refuse(source); } }.eval, prototype);
  // Each has its own `constructor`, the stand-in, where a function inherits the real one from `Function.prototype`;
  // what reaches `Function.prototype.constructor` reaches the real one (LLP 1027 D5).
  // Fixed, so no `delete` or write uncovers the inherited one.
  for (const f of [NoFunction, noEval]) Object.defineProperty(f, 'constructor', { value: NoFunction, writable: false, configurable: false });
  Object.defineProperty(realm, 'Function', { value: NoFunction, writable: true, configurable: true });
  Object.defineProperty(realm, 'eval', { value: noEval, writable: true, configurable: true });
}
export const now = Date.now.bind(Date);
// File versions must distinguish writes across tabs and workers, even when
// their clocks agree. Capture the host's randomness before a module replaces it.
const fillRandom = crypto.getRandomValues.bind(crypto);
export const fileVersion = () => fillRandom(new Uint32Array(4)).join('-');
// The URL the page was opened at, which names a drive and its scratch store:
// an app's router rewrites `location` as it navigates (the drive's `?agent&…`
// goes with it), the document's navigation entry keeps it. A page that opens
// its store, or a picker its own, after a navigation opens the same one
// (recipes F9). A worker has no entry and is handed its key.
export const launchHref = () => globalThis.performance?.getEntriesByType?.('navigation')[0]?.name ?? location.href;
// A development build's resolved app id, as twelve hex digits (scripts/agent-launch.mjs
// `developmentStoreName`): host/web-js/build.mjs writes it; a release (`--production`) leaves
// it null. Development apps share the dev server's origin, so this scopes by id apart from release (LLP 1116.004 D8).
const DEVELOPMENT_STORE = null;
// Whose store a page opens: the app's, or for a scripted drive (`?agent`) only
// a scratch store the drive names (`&storage=<name>`, `agent.mjs --storage`),
// apart from the app's own, as on native. null: this drive has no storage.
export function storageKey(appId, href = launchHref()) {
  const params = new URL(href).searchParams, name = params.get('storage'), own = DEVELOPMENT_STORE ? `${appId}@${DEVELOPMENT_STORE}` : appId;
  if (!(AGENT_ADMITTED && ['', '1'].includes(params.get('agent')))) return own;
  if (name == null) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(name) || name === '.' || name === '..') throw new Error("storage: one name of letters, digits, '.', '-' or '_'");
  return `${own}/agent/${name}`;
}
export const agentStorageRefusal = 'storage is unavailable in agent mode unless the drive names a scratch store (--storage <name>)';
// A read in a drive with no scratch store answers as an empty store would (LLP 1102 §3.17): the roots, empty, and
// nothing else, so a source that falls back on ENOENT (its first launch) does so; a write is refused (`agent`).
// js/src/prelude.js answers the same on native.
export const agentReads = ['readFile', 'readRange', 'readdir', 'stat', 'realpath'];
// Single-read byte ceiling matching ibex2::stdlib::fs::READ_BYTES (fits the
// 16 MiB MAX_HOST_WORK_BYTES base64 JSON envelope).
export const READ_BYTES = 12_582_900;
export const RESULT_LIMIT = 'storage result exceeds its byte limit';
export function parseReadRange(position, length, options, api = 'storage.fs.readRange()') {
  const nonNegative = n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  const safeInt = n => typeof n === 'number' && Number.isSafeInteger(n);
  if (!nonNegative(position)) throw new TypeError(`${api}: position must be a non-negative safe integer`);
  if (!nonNegative(length)) throw new TypeError(`${api}: length must be a non-negative safe integer`);
  let expect = null;
  if (options !== undefined) {
    if (!options || typeof options !== 'object') throw new TypeError(`${api}: options must be an object`);
    const raw = options.expect;
    if (raw !== undefined) {
      if (!raw || typeof raw !== 'object') {
        throw new TypeError(`${api}: expect must be a stat (modifiedMs and size)`);
      }
      const modifiedMs = raw.modifiedMs, size = raw.size;
      if (!safeInt(modifiedMs) || !nonNegative(size)) {
        throw new TypeError(`${api}: expect must be a stat (modifiedMs and size)`);
      }
      expect = { modifiedMs, size };
    }
  }
  return { position, length, expect };
}
export function emptyRead(op, path) {
  if (op === 'readdir' && Object.values(directories).includes(path)) return [];
  if (op === 'readRange' && typeof path === 'string' && Object.values(directories).includes(path.replace(/\/+$/, ''))) {
    throw Object.assign(new Error(`filesystem: read needs a regular file: ${path}`), { kind: 'Unavailable', code: 'EISDIR' });
  }
  throw Object.assign(new Error(`filesystem: no such file or directory: ${path} (a drive that names no scratch store reads an empty one; --storage <name> names one)`), { kind: 'Unavailable', code: 'ENOENT' });
}

// @ref LLP 1069.005 D2b — the launch seed a drive names (`&seed=`, default
// 1, as `exactTime().seed` reads it), or null outside the agent. Only a
// loopback page: a link that adds `?agent` to a deployed page must not make
// its PKCE verifiers predictable.
export function agentSeed(href = launchHref()) {
  const url = new URL(href);
  if (!(AGENT_ADMITTED && ['', '1'].includes(url.searchParams.get('agent'))) || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return null;
  const seed = Number(url.searchParams.get('seed') ?? 1);
  return Number.isSafeInteger(seed) && seed >= 0 && seed < 2 ** 32 ? seed : 1;
}

// @ref LLP 1069.005 D1b — "keep this key" on the web: the CryptoKeyPair
// itself (its private key non-extractable, so its bytes never reach script)
// in the realm's IndexedDB, under a handle `secret.keep` holds. `name` is
// storageKey's: the app's, a drive's scratch store, or null for a drive
// with none, which keeps its keys in the store's memory only. So does a
// browser that clones no CryptoKey (Playwright's WebKit; Safari clones
// one), and `say` journals that once. A store's memory ends with its
// realm: a key of a replaced iframe realm is no CryptoKey to the next.
const MEM = 'exact.key:mem:';
const snapshotPair = ({ privateKey, publicKey }) => ({ privateKey, publicKey });
// By the platform's own check, which a key of an iframe realm passes and a proxy of a key does not.
const keyType = Object.getOwnPropertyDescriptor(globalThis.CryptoKey?.prototype ?? {}, 'type')?.get;
const isCryptoKey = key => { try { keyType.call(key); return true; } catch { return false; } };
export function keyStore(name, indexedDB, say) {
  const memory = new Map();
  const putMemory = (handle, pair) => {
    const k = handle.replace(/^exact\.key:/, MEM);
    memory.set(k, snapshotPair(pair));
    return k;
  };
  const getMemory = handle => {
    const pair = memory.get(handle);
    return pair ? snapshotPair(pair) : null;
  };
  if (name === null || !indexedDB) {
    return { put: async (handle, pair) => putMemory(handle, pair), get: async handle => getMemory(handle) };
  }
  let opened = null, told = false;
  const open = () => opened ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(`exact.keys:${name}`, 1);
    request.onupgradeneeded = () => request.result.createObjectStore('keys');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => { opened = null; reject(request.error); };
  });
  const run = (db, mode, act) => new Promise((resolve, reject) => {
    const tx = db.transaction('keys', mode), request = act(tx.objectStore('keys'));
    tx.oncomplete = () => resolve(request.result);
    tx.onerror = tx.onabort = () => reject(tx.error ?? request.error);
  });
  return {
    async put(handle, pair) {
      const keys = snapshotPair(pair);
      const db = await open();
      try {
        await run(db, 'readwrite', store => store.put(keys, handle));
        return handle;
      } catch (error) {
        // Any value that cannot be cloned throws this; only a pair of keys is the browser's refusal.
        if (error?.name !== 'DataCloneError' || !isCryptoKey(keys.privateKey) || !isCryptoKey(keys.publicKey)) throw error;
        const kept = putMemory(handle, keys);
        if (!told) {
          told = true;
          say(`store.keepKey: not kept: this browser stores no CryptoKey (${error.name}), so the key is held in memory and does not outlast the page`);
        }
        return kept;
      }
    },
    async get(handle) {
      return getMemory(handle) ?? (await run(await open(), 'readonly', store => store.get(handle))) ?? null;
    },
  };
}

/** A kept session's read/modify/write spans every tab sharing its localStorage key. */
export function exclusiveSecret(store, prefix, name, work) {
  if (!globalThis.navigator?.locks) return Promise.reject(Object.assign(new Error('This browser cannot coordinate shared secret updates'), { name: 'NotSupportedError' }));
  return navigator.locks.request(`${prefix}${name}`, async () => {
    const discard = () => {
      store.pending.delete(name);
      if (store.writes) store.writes = store.writes.filter(([key]) => key !== name);
    };
    const key = prefix + name, marker = `exact.exclusive.${key}`;
    // A prior failed write belongs to an older snapshot, never this lease.
    discard();
    if (localStorage.getItem(marker) != null) {
      localStorage.removeItem(key); localStorage.removeItem(marker); store.map.delete(name);
    }
    const fresh = localStorage.getItem(key);
    if (fresh != null) store.map.set(name, fresh);
    else if (!store.map.get(name)?.startsWith(MEM)) store.map.delete(name);
    // Recovery is armed before the lease's first write (the store's `set`) or request with effects (`work`'s
    // argument), as on every host (LLP 1146 D5): an armed lease that fails or is cut off loses the secret.
    let armed = false;
    const arm = () => { if (!armed) { localStorage.setItem(marker, '1'); armed = true; } };
    (store.leased ??= new Map()).set(name, arm);
    let completed = false;
    try { const value = await work(arm); completed = true; return value; } finally {
      try { store.persist(); } finally { store.leased.delete(name); }
      if (store.pending.has(name)) {
        discard(); store.map.delete(name);
        localStorage.removeItem(key);
        throw new Error('The shared secret could not be persisted');
      }
      if (!completed && armed) { discard(); store.map.delete(name); localStorage.removeItem(key); }
      localStorage.removeItem(marker);
    }
  });
}


/** Automatic retries must share the lease; a value check alone races another tab. */
export async function retrySecretWrite(key, current, write, locks = globalThis.navigator?.locks) {
  if (!locks) throw new Error('This browser cannot coordinate a secret write retry');
  await locks.request(key, () => { if (current()) write(); });
}

if (globalThis.exact) globalThis.exact.retrySecretWrite = retrySecretWrite;
