// @ref LLP 1094.002 D1, D2, D3, D4, D7, D8 — shared drop-acceptance grammar,
// custom typed drag-data validation, `DropReject` encoding/decoding, per-item
// offer matching, three-verdict computation, and deterministic release-time
// custom-item budgeting for both Web targets (WASM and web-js).
//
// Zero external dependencies; mirrors `plan/src/drag_accept.rs` and is tested
// directly against `plan/src/drag_accept/cases.json`.

export const MAX_CUSTOM_TYPE_BYTES = 100;
export const CUSTOM_TYPE_PREFIX = 'x-exact/';
export const MAX_CUSTOM_NAME_BYTES = MAX_CUSTOM_TYPE_BYTES - CUSTOM_TYPE_PREFIX.length;
export const APPLE_CUSTOM_TYPE_PREFIX = 'dev.exact.type.';
export const MAX_CUSTOM_DATA_BYTES = 65_536;
export const MAX_DROP_CUSTOM_BYTES = 1_048_576;
export const MAX_DROP_CUSTOM_ITEMS = 256;
export const MAX_FILE_ENDING_BYTES = 16;

export const IANA_FILE_FAMILIES = new Set([
  'application',
  'audio',
  'font',
  'haptics',
  'image',
  'message',
  'model',
  'multipart',
  'text',
  'video',
]);

let textEncoder, textDecoderFatal;
const encodeUtf8 = (s) => (textEncoder ??= new TextEncoder()).encode(s);
const decodeUtf8Fatal = (bytes) => (textDecoderFatal ??= new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })).decode(bytes);

/** ASCII-only lowercasing (matching Rust `to_ascii_lowercase`). */
export const toAsciiLower = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

/** ASCII-only whitespace trimming (matching Rust `str::trim_ascii`: HT, LF, FF, CR, SP). */
const trimAscii = (s) => s.replace(/^[\t\n\x0c\r ]+|[\t\n\x0c\r ]+$/g, '');

/** Shared file-extension MIME lookup used by both Web lift (`drag-out.js`) and receipt (`drag-in.js`). */
const EXTENSION_MIMES = {
  txt: 'text/plain', text: 'text/plain', log: 'text/plain', md: 'text/markdown', markdown: 'text/markdown',
  html: 'text/html', htm: 'text/html', csv: 'text/csv', tsv: 'text/tab-separated-values', css: 'text/css',
  json: 'application/json', xml: 'application/xml', xhtml: 'application/xhtml+xml', yaml: 'application/yaml', yml: 'application/yaml',
  pdf: 'application/pdf', zip: 'application/zip',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  svg: 'image/svg+xml', heic: 'image/heic', heif: 'image/heif', tif: 'image/tiff', tiff: 'image/tiff', bmp: 'image/bmp', ico: 'image/vnd.microsoft.icon',
  mp4: 'video/mp4', mov: 'video/quicktime', m4v: 'video/x-m4v', webm: 'video/webm',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', flac: 'audio/flac',
};

/** Known concrete MIME type for a filename by extension, or `''` when the extension is unlisted. */
export function knownMimeOfExtension(name) {
  const s = String(name ?? '');
  const dot = s.lastIndexOf('.');
  if (dot > 0 && dot < s.length - 1) {
    const ext = toAsciiLower(s.slice(dot + 1));
    if (Object.hasOwn(EXTENSION_MIMES, ext)) return EXTENSION_MIMES[ext];
  }
  return '';
}

/** Concrete MIME type for a filename by extension, else `application/octet-stream`. */
export function mimeOfExtension(name) {
  return knownMimeOfExtension(name) || 'application/octet-stream';
}

/** Whether `s` is a well-formed Unicode string (contains no lone UTF-16 surrogates). */
export function isWellFormedUnicode(s) {
  if (typeof s !== 'string') return false;
  if (typeof s.isWellFormed === 'function') return s.isWellFormed();
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= s.length) return false;
      const next = s.charCodeAt(i + 1);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/** UTF-8 byte length of `s` without allocating a byte buffer; stops early once exceeding `limit`. */
export function utf8ByteLength(s, limit = Infinity) {
  if (typeof s !== 'string') return 0;
  if (s.length > limit) return limit + 1;
  let bytes = 0;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
    if (bytes > limit) return bytes;
  }
  return bytes;
}

/** Whether `name` matches `^[a-z0-9][a-z0-9.-]*$` and is at most 92 ASCII bytes. */
export function isValidCustomName(name) {
  return (
    typeof name === 'string'
    && name.length >= 1
    && name.length <= MAX_CUSTOM_NAME_BYTES
    && /^[a-z0-9][a-z0-9.-]*$/.test(name)
  );
}

/** Extracts `<name>` from a valid `x-exact/<name>` custom drag type, or `null`. */
export function customTypeName(ty) {
  if (typeof ty !== 'string' || ty.length > MAX_CUSTOM_TYPE_BYTES || !ty.startsWith(CUSTOM_TYPE_PREFIX)) {
    return null;
  }
  const name = ty.slice(CUSTOM_TYPE_PREFIX.length);
  return isValidCustomName(name) ? name : null;
}

/** Whether `ty` is a valid custom drag type (`^x-exact/[a-z0-9][a-z0-9.-]*$`, <= 100 bytes). */
export const isValidCustomType = (ty) => customTypeName(ty) !== null;

/** Maps a valid `x-exact/<name>` type to Apple's `dev.exact.type.<name>`, or `null`. */
export function appleCustomType(ty) {
  const name = customTypeName(ty);
  return name == null ? null : `${APPLE_CUSTOM_TYPE_PREFIX}${name}`;
}

/** Maps a raw Apple UTI matching `^dev\.exact\.type\.([a-z0-9][a-z0-9.-]*)$` back to `x-exact/<name>`. */
export function fromAppleCustomType(raw) {
  if (typeof raw !== 'string' || !raw.startsWith(APPLE_CUSTOM_TYPE_PREFIX)) return null;
  const name = raw.slice(APPLE_CUSTOM_TYPE_PREFIX.length);
  return isValidCustomName(name) ? `${CUSTOM_TYPE_PREFIX}${name}` : null;
}

/** Whether a raw Apple identifier lies in the reserved `dev.exact.type.*` namespace. */
export const isReservedAppleCustomType = (raw) => typeof raw === 'string' && raw.startsWith(APPLE_CUSTOM_TYPE_PREFIX);

/** Whether `data` fits within the 64 KiB UTF-8 byte bound and is well-formed Unicode for `DataTransfer(data=)`. */
export const isValidCustomData = (data) =>
  typeof data === 'string'
  && utf8ByteLength(data, MAX_CUSTOM_DATA_BYTES) <= MAX_CUSTOM_DATA_BYTES
  && isWellFormedUnicode(data);

/** Whether `ending` is a canonical lowercase file ending (`.csv`, `.tar.gz`):
 * starts with `.`, 2 to 16 ASCII bytes of lowercase letters, digits, `+` or `.`,
 * and does not end with `.` (LLP 1094.002 D2). */
export function isValidFileEnding(ending) {
  return (
    typeof ending === 'string'
    && ending.length >= 2
    && ending.length <= MAX_FILE_ENDING_BYTES
    && ending.charCodeAt(0) === 0x2e
    && ending.charCodeAt(ending.length - 1) !== 0x2e
    && /^\.[a-z0-9+.]+$/.test(ending)
  );
}

const isValidMimeSubtype = (sub) => /^[a-z0-9][a-z0-9.+-]*$/.test(sub);

function parseSingleToken(lower) {
  if (lower === 'files') return { kind: 'files', value: 'files' };
  if (lower === 'text/plain') return { kind: 'text', value: 'text/plain' };
  if (lower === 'text/uri-list') return { kind: 'url', value: 'text/uri-list' };
  if (lower.startsWith('.')) {
    return isValidFileEnding(lower) ? { kind: 'ending', value: lower } : null;
  }
  if (lower.startsWith(CUSTOM_TYPE_PREFIX)) {
    return isValidCustomType(lower) ? { kind: 'custom', value: lower } : null;
  }
  const slash = lower.indexOf('/');
  if (slash < 0 || lower.indexOf('/', slash + 1) >= 0) return null;
  const family = lower.slice(0, slash);
  const sub = lower.slice(slash + 1);
  if (!IANA_FILE_FAMILIES.has(family)) return null;
  if (sub === '*') return { kind: 'wildcard', value: `${family}/*`, family };
  return isValidMimeSubtype(sub) ? { kind: 'mime', value: lower } : null;
}

const isFilePredicate = (tok) =>
  tok.kind === 'files' || tok.kind === 'wildcard' || tok.kind === 'mime' || tok.kind === 'ending';

/** Strips optional MIME parameters (`;...`) and ASCII-lowercases a file MIME string. */
export function normalizeMime(mime) {
  if (typeof mime !== 'string') return '';
  const semi = mime.indexOf(';');
  const bare = trimAscii(semi >= 0 ? mime.slice(0, semi) : mime);
  return toAsciiLower(bare);
}

/** Whether a concrete file MIME matches one parsed file predicate token. */
export function tokenMatchesFileMime(tok, mime) {
  const lower = normalizeMime(mime);
  if (tok.kind === 'files') return true;
  if (tok.kind === 'wildcard') {
    const slash = lower.indexOf('/');
    return slash > 0 && lower.slice(0, slash) === tok.family && slash + 1 < lower.length;
  }
  if (tok.kind === 'mime') return lower === tok.value;
  return false;
}

/** Whether a file's name matches one parsed file ending token (ASCII case-insensitive suffix). */
export function tokenMatchesFileName(tok, name) {
  if (tok.kind !== 'ending' || typeof name !== 'string' || name.length < tok.value.length) return false;
  return toAsciiLower(name).endsWith(tok.value);
}

/** Parses a compile-time literal `dropAccept` string strictly per D2 and D8. */
export function parseDropAcceptLiteral(raw) {
  if (typeof raw !== 'string' || !trimAscii(raw)) {
    return { ok: false, error: 'empty' };
  }
  const parts = raw.split(',').map((part) => toAsciiLower(trimAscii(part)));
  if (parts.includes('none')) {
    return parts.length === 1
      ? { ok: true, rule: { kind: 'none', tokens: [] } }
      : { ok: false, error: 'mixed-none' };
  }
  const tokens = [];
  const seen = new Set();
  for (const part of parts) {
    if (!part) return { ok: false, error: 'invalid-token', token: '' };
    const tok = parseSingleToken(part);
    if (!tok) return { ok: false, error: 'invalid-token', token: part };
    if (!seen.has(tok.value)) {
      seen.add(tok.value);
      tokens.push(tok);
    }
  }
  return { ok: true, rule: { kind: 'tokens', tokens } };
}

/** Parses a runtime / bound `dropAccept` attribute (`null` / `undefined` = omitted). */
export function parseDropAcceptBound(raw) {
  if (raw == null) {
    return { rule: { kind: 'omitted', tokens: [] }, refused: [] };
  }
  const text = String(raw);
  if (!trimAscii(text)) {
    return { rule: { kind: 'none', tokens: [] }, refused: [] };
  }
  const parts = text.split(',').map((part) => toAsciiLower(trimAscii(part)));
  if (parts.includes('none')) {
    if (parts.length === 1) return { rule: { kind: 'none', tokens: [] }, refused: [] };
    return {
      rule: { kind: 'none', tokens: [] },
      refused: ['dropAccept: refused: `none` cannot be combined with other tokens'],
    };
  }
  const tokens = [];
  const seen = new Set();
  const refused = [];
  for (const part of parts) {
    if (!part) {
      refused.push('dropAccept: refused: empty token');
      continue;
    }
    const tok = parseSingleToken(part);
    if (tok) {
      if (!seen.has(tok.value)) {
        seen.add(tok.value);
        tokens.push(tok);
      }
    } else {
      refused.push(`dropAccept: refused: invalid token ${JSON.stringify(part)}`);
    }
  }
  return tokens.length
    ? { rule: { kind: 'tokens', tokens }, refused }
    : { rule: { kind: 'none', tokens: [] }, refused };
}

/** Encodes `dropReject` values into the newline-terminated percent-encoded wire format
 * matching `Stdlib::EncodeURIComponent` / `exact_route::encode_uri_component` (D7). */
export function encodeDropReject(values) {
  const HEX = '0123456789ABCDEF';
  let out = '';
  for (const v of values) {
    for (const b of encodeUtf8(String(v))) {
      const unreserved =
        (b >= 0x30 && b <= 0x39)
        || (b >= 0x41 && b <= 0x5a)
        || (b >= 0x61 && b <= 0x7a)
        || b === 0x2d || b === 0x5f || b === 0x2e || b === 0x21
        || b === 0x7e || b === 0x2a || b === 0x27 || b === 0x28 || b === 0x29;
      if (unreserved) out += String.fromCharCode(b);
      else out += `%${HEX[b >> 4]}${HEX[b & 0x0f]}`;
    }
    out += '\n';
  }
  return out;
}

function hexNibble(code) {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

function percentDecodeUtf8(part) {
  const bytes = [];
  for (let i = 0; i < part.length; ) {
    const ch = part.charCodeAt(i);
    if (ch === 0x25) {
      if (i + 2 >= part.length) return null;
      const hi = hexNibble(part.charCodeAt(i + 1));
      const lo = hexNibble(part.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) return null;
      bytes.push((hi << 4) | lo);
      i += 3;
    } else if (ch < 0x80) {
      bytes.push(ch);
      i += 1;
    } else {
      let j = i + 1;
      while (j < part.length && part.charCodeAt(j) !== 0x25 && part.charCodeAt(j) >= 0x80) j++;
      for (const b of encodeUtf8(part.slice(i, j))) bytes.push(b);
      i = j;
    }
  }
  try {
    return decodeUtf8Fatal(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** Decodes a `DropReject` wire string (D7): strips at most one trailing `\n`. Returns `null` if malformed. */
export function decodeDropReject(raw) {
  if (typeof raw !== 'string') return null;
  if (raw === '') return [];
  if (!raw.endsWith('\n')) return null;
  const parts = raw.slice(0, -1).split('\n');
  const out = [];
  for (const part of parts) {
    const decoded = percentDecodeUtf8(part);
    if (decoded === null) return null;
    out.push(decoded);
  }
  return out;
}

/** Exact UTF-8 / code-unit equality test for `dropReject` (D2: no normalization, folding, or trimming). */
export function isRejectedValue(value, reject) {
  if (!reject?.length) return false;
  for (let i = 0; i < reject.length; i++) {
    if (reject[i] === value) return true;
  }
  return false;
}

export const ruleAcceptsCustom = (rule) =>
  rule?.kind === 'tokens' && rule.tokens.some((tok) => tok.kind === 'custom');

export const ruleExplicitTakesFilesOrCustom = (rule) =>
  rule?.kind === 'tokens' && rule.tokens.some((tok) => isFilePredicate(tok) || tok.kind === 'custom');

export function ruleAllowsText(rule) {
  if (!rule || rule.kind === 'omitted') return true;
  if (rule.kind === 'none') return false;
  return rule.tokens.some((tok) => tok.kind === 'text');
}

export function ruleAllowsUrl(rule) {
  if (!rule || rule.kind === 'omitted') return true;
  if (rule.kind === 'none') return false;
  return rule.tokens.some((tok) => tok.kind === 'url');
}

export function ruleAllowsAnyFile(rule) {
  if (!rule || rule.kind === 'omitted') return true;
  if (rule.kind === 'none') return false;
  return rule.tokens.some(isFilePredicate);
}

export function ruleAllowsFileMime(rule, mime) {
  if (!rule || rule.kind === 'omitted') return true;
  if (rule.kind === 'none') return false;
  return rule.tokens.some((tok) => tokenMatchesFileMime(tok, mime));
}

/** Whether `rule` accepts a regular file at release time by its concrete MIME types or delivered name (D4). */
export function ruleAllowsFile(rule, mimes, name = null) {
  if (!rule || rule.kind === 'omitted') return true;
  if (rule.kind === 'none') return false;
  const list = Array.isArray(mimes) ? mimes : (mimes ? [mimes] : []);
  return rule.tokens.some((tok) => {
    if (tok.kind === 'files') return true;
    if (tok.kind === 'wildcard' || tok.kind === 'mime') return list.some((m) => tokenMatchesFileMime(tok, m));
    if (tok.kind === 'ending') return name != null && tokenMatchesFileName(tok, name);
    return false;
  });
}

/** Selects the first matching custom token in `rule` declaration order from `offeredCustomTypes`. */
export function winningCustomType(rule, offeredCustomTypes) {
  if (rule?.kind !== 'tokens' || !offeredCustomTypes?.length) return null;
  for (const tok of rule.tokens) {
    if (tok.kind === 'custom' && offeredCustomTypes.includes(tok.value)) return tok.value;
  }
  return null;
}

/** Whether `item` matches a file predicate in `rule` (for editable-field ancestor precedence). */
export function itemMatchesFile(item, rule) {
  if (!rule || rule.kind === 'omitted') {
    return Boolean(item.has_file || item.unknown_file_type || item.provisional_uri_list);
  }
  if (rule.kind === 'none') return false;
  return rule.tokens.some((tok) => {
    if (tok.kind === 'files') {
      return Boolean(item.has_file || item.unknown_file_type || item.provisional_uri_list);
    }
    if (tok.kind === 'wildcard' || tok.kind === 'mime') {
      return Boolean(
        item.unknown_file_type
        || item.provisional_uri_list
        || (item.has_file && (item.file_mimes ?? []).some((m) => tokenMatchesFileMime(tok, m))),
      );
    }
    if (tok.kind === 'ending') {
      return Boolean(
        item.unknown_file_name
        || item.provisional_uri_list
        || (item.has_file && item.file_name != null && tokenMatchesFileName(tok, item.file_name)),
      );
    }
    return false;
  });
}

/** Whether `item` matches at least one non-custom token in `rule`. */
export function itemMatchesNonCustom(item, rule) {
  if (!rule || rule.kind === 'omitted') {
    return Boolean(
      item.has_file
      || item.unknown_file_type
      || item.provisional_uri_list
      || item.has_text
      || item.has_url
      || item.provisional_text_link,
    );
  }
  if (rule.kind === 'none') return false;
  return rule.tokens.some((tok) => {
    if (tok.kind === 'text') return Boolean(item.has_text || item.provisional_text_link);
    if (tok.kind === 'url') return Boolean(item.has_url || item.provisional_uri_list || item.provisional_text_link);
    if (tok.kind === 'files') return Boolean(item.has_file || item.unknown_file_type || item.provisional_uri_list);
    if (tok.kind === 'wildcard' || tok.kind === 'mime') {
      return Boolean(
        item.unknown_file_type
        || item.provisional_uri_list
        || (item.has_file && (item.file_mimes ?? []).some((m) => tokenMatchesFileMime(tok, m))),
      );
    }
    if (tok.kind === 'ending') {
      return Boolean(
        item.unknown_file_name
        || item.provisional_uri_list
        || (item.has_file && item.file_name != null && tokenMatchesFileName(tok, item.file_name)),
      );
    }
    return false;
  });
}

/** Whether `item` matches at least one custom token in `rule`, honoring `dropReject` under `localProvenance`. */
export function itemMatchesCustom(item, rule, reject = [], localProvenance = false) {
  const winner = winningCustomType(rule, item.custom_types ?? []);
  if (!winner) return false;
  if (!localProvenance) return true;
  const local = item.local_custom_data;
  if (Array.isArray(local) && local.length === 2 && local[0] === winner) {
    return !isRejectedValue(local[1], reject);
  }
  return true;
}

export function itemMatches(item, rule, reject = [], localProvenance = false) {
  return itemMatchesNonCustom(item, rule) || itemMatchesCustom(item, rule, reject, localProvenance);
}

/** Whether an offer of `items` is accepted by `rule` and `reject` (D2, D4). */
export function offerAccepts(items, rule, reject = [], localProvenance = false) {
  return items.some((item) => itemMatches(item, rule, reject, localProvenance));
}

/** Counts physical items accepted by `rule` and `reject`. */
export function countMatchingItems(items, rule, reject = [], localProvenance = false) {
  let count = 0;
  for (const item of items) if (itemMatches(item, rule, reject, localProvenance)) count++;
  return count;
}

/** Target-independent, deduplicated, lexicographically sorted lowercase `DragEvent.types` (D1). */
export function offerTypes(items) {
  const set = new Set();
  for (const item of items) {
    if (item.has_text || item.provisional_text_link) set.add('text/plain');
    if (item.has_url || item.provisional_uri_list) set.add('text/uri-list');
    if (item.has_file || item.unknown_file_type) {
      set.add('files');
      for (const mime of item.file_mimes ?? []) {
        const lower = normalizeMime(mime);
        const slash = lower.indexOf('/');
        if (slash > 0 && IANA_FILE_FAMILIES.has(lower.slice(0, slash)) && slash + 1 < lower.length) {
          set.add(lower);
        }
      }
    }
    for (const custom of item.custom_types ?? []) {
      if (isValidCustomType(custom)) set.add(custom);
    }
  }
  return [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** Single semantic drop verdict at a point (D3): `'cancel' | 'copy' | 'forbidden'`. */
export function computeVerdict(hasDrop, sourceAllowsCopy, fieldKeepsNative, isOwnSourceSelfHover, accepts) {
  if (!hasDrop || fieldKeepsNative) return 'cancel';
  if (sourceAllowsCopy && accepts) return 'copy';
  if (isOwnSourceSelfHover) return 'cancel';
  return 'forbidden';
}

/** Release-time custom-item pipeline (D1): bounds -> ascending index -> `dropReject` before 1 MiB budget. */
export function filterAndBudgetCustomItems(decoded, reject = []) {
  const valid = [];
  for (const item of decoded) {
    const idx = item.index;
    const ty = item.type ?? item.custom_type;
    const data = item.data;
    if (
      Number.isInteger(idx)
      && idx >= 0
      && idx < MAX_DROP_CUSTOM_ITEMS
      && isValidCustomType(ty)
      && isValidCustomData(data)
    ) {
      valid.push({ index: idx, type: ty, data });
    }
  }
  valid.sort((a, b) => a.index - b.index);
  const admitted = [];
  const seen = new Set();
  let used = 0;
  let skippedBudget = 0;
  for (const item of valid) {
    if (seen.has(item.index)) continue;
    seen.add(item.index);
    if (isRejectedValue(item.data, reject)) continue;
    const len = utf8ByteLength(item.data);
    if (used + len > MAX_DROP_CUSTOM_BYTES) {
      skippedBudget++;
      continue;
    }
    used += len;
    admitted.push(item);
  }
  return { admitted, skippedBudget };
}
