// @ref LLP 1094.001 D1–D3, LLP 1094.002 D1–D4, D7 — a drag into the page, on
// both web targets: canonical per-item offer extraction, single-owner drop
// verdict evaluation (`cancel` / `copy` / `forbidden`) with `dropAccept` /
// `dropReject` and editable-field precedence, release-time channel filtering,
// and custom `x-exact/*` string extraction. The JS target's files.js and the
// wasm target's binding (`dragEvent`) take the drop; documents-glue.js owns
// the single document-level verdict and hover tracker.

import { domIntrinsics } from './dom-intrinsics.js';
import { captureLiftForDrop, currentLift, endLift, isSameLiftSource, liftMatchesTransfer, ownFiles } from './page-drag.js';
import {
  MAX_CUSTOM_DATA_BYTES,
  computeVerdict,
  decodeDropReject,
  filterAndBudgetCustomItems,
  isRejectedValue,
  isValidCustomData,
  isValidCustomType,
  isWellFormedUnicode,
  itemMatchesCustom,
  itemMatchesFile,
  mimeOfExtension,
  normalizeMime,
  offerAccepts,
  offerTypes,
  parseDropAcceptBound,
  ruleAllowsAnyFile,
  ruleAllowsFile,
  ruleAllowsText,
  ruleAllowsUrl,
  utf8ByteLength,
  winningCustomType,
} from './drag-accept.js';

const TEXT_CONTROL = ':is(input:is(:not([type]), [type=text i], [type=search i], [type=url i], [type=tel i], [type=email i], [type=password i], [type=number i]), textarea):not(:disabled, [readonly])';
const CONTENT_EDITABLE = ':is([contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]):not(:disabled, [readonly])';
/** A field that inserts a drop's text itself while it can be edited: a text input, a textarea or an editable element.
 * The agent's Chrome drop asks it too (scripts/agent-drag.mjs). */
export const FIELDS = ':is(input:is(:not([type]), [type=text i], [type=search i], [type=url i], [type=tel i], [type=email i], [type=password i], [type=number i]), textarea, [contenteditable=""], [contenteditable="true" i], [contenteditable="plaintext-only" i]):not(:disabled, [readonly])';
/** An enabled `<input type="file">`, which takes a dropped file natively unless an Exact `drop` owner claims or refuses it. */
export const FILE_INPUT = 'input[type=file i]:not(:disabled)';

const COPY_ALLOWED = new Set(['copy', 'copyLink', 'copyMove', 'all', 'uninitialized']);

/** Concrete MIME type for a dropped `File`, falling back to its filename suffix when `file.type` is empty. */
export function mimeOfFile(file) {
  const raw = normalizeMime(file?.type ?? '');
  if (raw) return raw;
  return mimeOfExtension(file?.name ?? '');
}

/** Whether a `DataTransferItem` is known to be a directory (matches `files`/omitted only, never a file MIME). */
function isDirectoryItem(item) {
  try {
    return Boolean(item?.webkitGetAsEntry?.()?.isDirectory);
  } catch {
    return false;
  }
}

/** Extracts validated `x-exact/*` custom types backed by a real `kind === "string"` DataTransferItem (D1).
 * Never falls back to `dataTransfer.types`, so missing/empty `items` or hostile `kind === "file"` items
 * cannot manufacture custom entries. */
function stringCustomTypesOf(dataTransfer) {
  if (!dataTransfer || dataTransfer.items == null) return [];
  const seen = new Set();
  const out = [];
  for (const it of [...dataTransfer.items]) {
    if (it?.kind === 'string' && isValidCustomType(it.type) && !seen.has(it.type)) {
      seen.add(it.type);
      out.push(it.type);
    }
  }
  return out;
}

/** Reads `dropAccept` and `dropReject` from a DOM node (or lightweight test element). */
export function readTargetPolicy(el, logRefusal = null) {
  const { getAttr } = domIntrinsics();
  const rawAccept = getAttr(el, 'data-dropaccept');
  const { rule, refused } = parseDropAcceptBound(rawAccept);
  if (logRefusal && refused.length) {
    for (const line of refused) logRefusal(el, line);
  }
  const rawReject = getAttr(el, 'data-dropreject');
  const reject = rawReject == null ? [] : (decodeDropReject(rawReject) ?? []);
  return { rule, reject };
}

/** Builds the canonical per-item `OfferItem[]` snapshot from `dataTransfer` and verified same-page `lift`
 * without calling `dataTransfer.getData()` (safe during hover protected mode, D1/D2/D4). */
export function offerItemsOf(dataTransfer, lift = currentLift(), probe = null) {
  if (!dataTransfer) return [];
  const isProbe = Boolean(probe);
  const probeFiles = Array.isArray(probe) ? probe : null;
  const types = [...(dataTransfer.types ?? [])];
  const hasItems = dataTransfer.items != null;
  const rawItems = hasItems ? [...dataTransfer.items] : [];
  const matchedLift = liftMatchesTransfer(lift, dataTransfer);
  const items = [];

  const fileEntries = hasItems ? rawItems.filter((it) => it.kind === 'file') : [];
  const stringEntries = hasItems ? rawItems.filter((it) => it.kind === 'string') : [];

  if (fileEntries.length) {
    for (let i = 0; i < fileEntries.length; i++) {
      const entry = fileEntries[i];
      const probeMeta = probeFiles ? probeFiles[i] : null;
      const isDir = probeMeta ? Boolean(probeMeta.isDirectory) : isDirectoryItem(entry);
      // An item's File is its own `getAsFile()`, not `files[i]` (see `receive`). During hover
      // protected mode it has none, and during the driver's synthetic probe it must not be read
      // (the real browser hides file names until drop), so a regular file carries
      // `unknown_file_name: true` until release (D2, D4).
      // A directory (e.g. `data.csv` or `Pictures.png`) carries neither MIME nor filename: it
      // matches `files`/omitted only and never claims a MIME- or ending-filtered drop (D2, D4).
      const file = !isProbe && !isDir ? entry.getAsFile?.() ?? null : null;
      const rawType = isDir
        ? ''
        : probeMeta
          ? (probeMeta.unknown ? '' : normalizeMime(probeMeta.mime || ''))
          : (file ? mimeOfFile(file) : normalizeMime(entry.type || ''));
      const fileName = !isDir && file && typeof file.name === 'string' && file.name ? file.name : null;
      items.push({
        has_text: false,
        has_url: false,
        has_file: true,
        file_mimes: rawType ? [rawType] : [],
        unknown_file_type: !isDir && (probeMeta?.unknown ? true : !rawType),
        provisional_uri_list: false,
        provisional_text_link: false,
        file_name: fileName,
        unknown_file_name: !isDir && !file,
        custom_types: [],
        local_custom_data: null,
      });
    }
  } else if (types.includes('Files')) {
    const dtFiles = !isProbe && dataTransfer.files ? [...dataTransfer.files] : [];
    if (dtFiles.length) {
      for (const f of dtFiles) {
        const rawType = mimeOfFile(f);
        items.push({
          has_text: false,
          has_url: false,
          has_file: true,
          file_mimes: rawType ? [rawType] : [],
          unknown_file_type: !rawType,
          provisional_uri_list: false,
          provisional_text_link: false,
          file_name: typeof f.name === 'string' && f.name ? f.name : null,
          unknown_file_name: false,
          custom_types: [],
          local_custom_data: null,
        });
      }
    } else {
      items.push({
        has_text: false,
        has_url: false,
        has_file: true,
        file_mimes: [],
        unknown_file_type: true,
        provisional_uri_list: false,
        provisional_text_link: false,
        file_name: null,
        unknown_file_name: true,
        custom_types: [],
        local_custom_data: null,
      });
    }
  } else if (matchedLift && lift.filesMeta?.length) {
    // Same-page drag carries shipped files as links in `text/uri-list` during hover.
    for (const f of lift.filesMeta) {
      const rawType = normalizeMime(f.type || '');
      const fileName = typeof f.name === 'string' && f.name ? f.name : null;
      items.push({
        has_text: false,
        has_url: false,
        has_file: true,
        file_mimes: rawType ? [rawType] : [],
        unknown_file_type: !rawType,
        provisional_uri_list: false,
        provisional_text_link: false,
        file_name: fileName,
        unknown_file_name: fileName === null,
        custom_types: [],
        local_custom_data: null,
      });
    }
  }

  // Carrier-kind disjointness (D1): custom `x-exact/*` types strictly require
  // an actual `item.kind === "string"` carrier. Plain text and URI-list come
  // from string items when present, falling back to `types` when no string
  // items are populated (and no file item collides with that MIME).
  const hasText =
    stringEntries.some((it) => it.type === 'text/plain') ||
    (!stringEntries.length && !fileEntries.some((it) => it.type === 'text/plain') && types.includes('text/plain'));
  const rawHasUrl =
    stringEntries.some((it) => it.type === 'text/uri-list') ||
    (!stringEntries.length && !fileEntries.some((it) => it.type === 'text/uri-list') && types.includes('text/uri-list'));
  const hasUrl = rawHasUrl && !(matchedLift && lift.filesMeta?.length && !lift.hasUrl);
  const customTypes = stringCustomTypesOf(dataTransfer);

  if (hasText || hasUrl || customTypes.length) {
    const localCustomData =
      matchedLift && lift.customType != null && lift.customData != null && customTypes.includes(lift.customType)
        ? [lift.customType, lift.customData]
        : null;
    items.push({
      has_text: hasText,
      has_url: hasUrl,
      has_file: false,
      file_mimes: [],
      unknown_file_type: false,
      provisional_uri_list: false,
      provisional_text_link: false,
      file_name: null,
      unknown_file_name: false,
      custom_types: customTypes,
      local_custom_data: localCustomData,
    });
  }

  return items;
}

/** Snapshots the drag offer of a native drag event for hover/drop evaluation (D1–D4).
 * Pass `atRelease = true` on `drop` so release-time ownership and field precedence can consult
 * unlocked `dataTransfer.getData()` for permitted custom `x-exact/*` types against `dropReject`. */
export function offerFromTransfer(dataTransfer, lift = currentLift(), atRelease = false, probe = false) {
  const items = offerItemsOf(dataTransfer, lift, probe);
  const allowed = dataTransfer?.effectAllowed ?? 'uninitialized';
  const localProvenance = liftMatchesTransfer(lift, dataTransfer);
  return {
    items,
    types: offerTypes(items),
    copy: Boolean(probe) || COPY_ALLOWED.has(allowed),
    liftRef: localProvenance && lift ? new WeakRef(lift) : null,
    localProvenance,
    dataTransfer: atRelease ? dataTransfer : null,
  };
}

/** Returns the D1 journal refusal line for an invalid custom string payload, or `null` when valid. */
function customPayloadError(rawVal) {
  if (typeof rawVal !== 'string' || utf8ByteLength(rawVal, MAX_CUSTOM_DATA_BYTES) > MAX_CUSTOM_DATA_BYTES) {
    return `drop: custom drag data exceeds ${MAX_CUSTOM_DATA_BYTES} UTF-8 bytes`;
  }
  if (!isWellFormedUnicode(rawVal)) {
    return 'drop: custom drag data is not valid Unicode';
  }
  return null;
}

/** Whether `item` matches `rule`'s custom `x-exact/*` channel at hover or release (D1, D2, D4).
 * At release (`releaseDt != null`), evaluates unlocked `getData(winner)` against `reject` for both
 * local and external drags; when `forFieldClaim` is true, also excludes oversized/malformed custom
 * payloads that cannot survive receipt so a native editable field keeps its plain-text drop, and
 * records their D1 refusal diagnostic in `invalidErrors`. */
function customMatchesForOwner(item, rule, reject, localProvenance, releaseDt, forFieldClaim = false, invalidByType = null) {
  if (!itemMatchesCustom(item, rule, reject, localProvenance)) return false;
  if (!releaseDt || typeof releaseDt.getData !== 'function') return true;
  const winner = winningCustomType(rule, item.custom_types ?? []);
  if (winner == null) return false;
  const rawVal = releaseDt.getData(winner);
  const err = customPayloadError(rawVal);
  if (err != null) {
    if (forFieldClaim && invalidByType && !invalidByType.has(winner)) invalidByType.set(winner, err);
    return !forFieldClaim;
  }
  return !isRejectedValue(rawVal, reject);
}

/** Whether a drag carries anything Exact tracks: files, plain text, a link, or a valid `x-exact/*` string (D4). */
export const carries = (dataTransfer, lift = currentLift()) => offerItemsOf(dataTransfer, lift).length > 0;

const isHtmlElement = (el) => {
  const ns = domIntrinsics().nsOf(el);
  return !ns || ns === 'http://www.w3.org/1999/xhtml';
};
const isEditableHtml = (el) => {
  const { editableOf, matchesSel } = domIntrinsics();
  if (!el || !isHtmlElement(el)) return false;
  const ed = editableOf(el);
  return Boolean(typeof ed === 'boolean' ? ed : matchesSel(el, CONTENT_EDITABLE));
};

/** Returns the native editable field or HTML editing host owning `hit` if `hit` actually supports native text
 * insertion, else `null`. Resolves `<input>`/`<textarea>` directly, skips non-XHTML (SVG/MathML) wrappers and
 * `contenteditable="false"` islands (Exact Markdown atoms), and walks up to the outermost contiguous editable
 * ancestor (the HTML editing host) so nested `contenteditable="true"` children stay owned by their host. */
export function editableFieldAt(hit) {
  if (!hit) return null;
  const { nodeTypeOf, parentElOf, parentNodeOf, closestOf, editableOf, nsOf, tagOf, containsOf } = domIntrinsics();
  const el = nodeTypeOf(hit) === 3 ? parentElOf(hit) : hit;
  if (!el) return null;
  const control = closestOf(el, TEXT_CONTROL);
  if (control) return control;
  if (typeof editableOf(el) === 'boolean' || nsOf(el)) {
    let cur = el;
    while (cur && (nodeTypeOf(cur) == null || nodeTypeOf(cur) === 1) && !isHtmlElement(cur)) cur = parentElOf(cur) ?? parentNodeOf(cur);
    if (!cur || (nodeTypeOf(cur) != null && nodeTypeOf(cur) !== 1) || !isEditableHtml(cur)) return null;
    let parent = parentElOf(cur) ?? parentNodeOf(cur);
    while (parent && (nodeTypeOf(parent) == null || nodeTypeOf(parent) === 1)) {
      if (!isHtmlElement(parent)) {
        parent = parentElOf(parent) ?? parentNodeOf(parent);
        continue;
      }
      if (!isEditableHtml(parent)) break;
      cur = parent;
      parent = parentElOf(cur) ?? parentNodeOf(cur);
    }
    return cur;
  }
  // Lightweight non-DOM unit-test mocks without `isContentEditable` or `namespaceURI`.
  const field = closestOf(el, FIELDS);
  if (!field) return null;
  const tag = tagOf(field).toLowerCase();
  if (tag !== 'input' && tag !== 'textarea') {
    const island = closestOf(el, '[contenteditable="false" i]');
    if (island && island !== field && containsOf(field, island)) return null;
  }
  return field;
}

/** Returns an enabled `<input type="file">` owning `hit`, else `null`. */
export function fileInputAt(hit) {
  if (!hit) return null;
  const { nodeTypeOf, parentElOf, closestOf } = domIntrinsics();
  const el = nodeTypeOf(hit) === 3 ? parentElOf(hit) : hit;
  return el ? closestOf(el, FILE_INPUT) : null;
}

/** Evaluates semantic verdict (`cancel` / `copy` / `forbidden`) for a specific `owner` node at `hit` (D2, D3).
 * Sets `provisionalFieldClaim` when hovering an editable field inside an explicit ancestor whose claim over the
 * field relies solely on hover-unverified data (an `unknown_file_type` file or an external `x-exact/*` item while
 * `text/plain` is also carried), so hover preserves the field's native drop slot in Chromium/WebKit in case
 * release rejects the provisional item and yields to native text insertion (D2, D4). */
export function evaluateOwner(owner, hit, offer, logRefusal = null) {
  if (!owner) {
    return { owner: null, verdict: 'cancel', rule: null, reject: [], fieldKeepsNative: false, provisionalFieldClaim: false, invalidCustomErrors: [] };
  }
  const items = offer?.items ?? [];
  const { rule, reject } = readTargetPolicy(owner, logRefusal);
  const localProvenance = Boolean(offer?.localProvenance);
  const releaseDt = offer?.dataTransfer ?? null;
  const field = editableFieldAt(hit);
  let fieldKeepsNative = false;
  let provisionalFieldClaim = false;
  const invalidByType = new Map();
  if (field && field !== owner && domIntrinsics().containsOf(owner, field)) {
    if (!items.length) {
      // Unrecognized drag (e.g. `text/html`-only) over a field inside a non-own-drop ancestor: field keeps native editing.
      fieldKeepsNative = true;
    } else {
      const hasFiles = items.some((it) => it.has_file || it.unknown_file_type || it.provisional_uri_list);
      const hasText = items.some((it) => it.has_text || it.provisional_text_link);
      if (rule.kind === 'omitted') {
        // Preserves LLP 1094.001 D2 verbatim: a field keeps plain text with no files.
        fieldKeepsNative = !hasFiles && hasText;
      } else if (hasText) {
        // Explicit `dropAccept` on enclosing ancestor claims over field only when it
        // matches files or a surviving `x-exact/*` item on this drag (D2, D4).
        const ancestorClaims = items.some(
          (it) => itemMatchesFile(it, rule) || customMatchesForOwner(it, rule, reject, localProvenance, releaseDt, true, invalidByType),
        );
        fieldKeepsNative = !ancestorClaims;
        if (ancestorClaims && !releaseDt) {
          const ruleAcceptsAnyFile = rule.kind === 'tokens' && rule.tokens.some((tok) => tok.kind === 'files');
          // External file items with a MIME-specific predicate stay provisional during hover because Chromium
          // exposes a filename-guessed MIME (e.g. `image/png` for a directory named `Pictures.png`) while
          // `webkitGetAsEntry()` is unavailable in protected mode (D2, D4).
          const definitiveClaim = items.some((it) => {
            const definitiveFile =
              (ruleAcceptsAnyFile && it.has_file)
              || (localProvenance && it.has_file && !it.provisional_uri_list && ruleAllowsFile(rule, it.file_mimes, it.file_name));
            const definitiveCustom =
              localProvenance && it.local_custom_data != null && itemMatchesCustom(it, rule, reject, true);
            return definitiveFile || definitiveCustom;
          });
          provisionalFieldClaim = !definitiveClaim;
        }
      }
    }
  }
  const activeLift = offer?.liftRef ? offer.liftRef.deref() : offer?.lift;
  const isOwnSourceSelfHover = localProvenance && isSameLiftSource(activeLift, owner);
  let accepts = items.length > 0 && offerAccepts(items, rule, reject, localProvenance);
  if (accepts && !fieldKeepsNative && releaseDt && rule.kind === 'tokens') {
    // At release, re-check against unlocked custom payload bytes so `dropReject` excludes external items
    // before ownership claims the native drop event (D2, D4).
    accepts = items.some(
      (it) =>
        itemMatchesFile(it, rule)
        || (it.has_text && ruleAllowsText(rule))
        || (it.has_url && ruleAllowsUrl(rule))
        || customMatchesForOwner(it, rule, reject, localProvenance, releaseDt, false),
    );
  }
  const verdict = computeVerdict(true, Boolean(offer?.copy), fieldKeepsNative, isOwnSourceSelfHover, accepts);
  const invalidEntries = fieldKeepsNative ? [...invalidByType.entries()] : [];
  return {
    owner,
    verdict,
    rule,
    reject,
    fieldKeepsNative,
    provisionalFieldClaim: verdict === 'copy' && provisionalFieldClaim,
    invalidCustomErrors: [...new Set(invalidEntries.map(([, err]) => err))],
    invalidCustomByType: invalidEntries,
  };
}

/** Finds the single winning enabled non-inert `drop` owner at `hit` and computes its verdict (D2, D3).
 * When `hit` is inside a native editable field and an inner enclosing ancestor yields to native editing,
 * continues walking outward so an outer explicit `dropAccept` ancestor claiming files or `x-exact/*`
 * can still claim over the field while preserving any inner target's non-yielding `Forbidden` verdict. */
export function evaluateAt(hit, offer, retired = null, logRefusal = null) {
  if (!hit) {
    return { owner: null, verdict: 'cancel', rule: null, reject: [], fieldKeepsNative: false, provisionalFieldClaim: false, invalidCustomErrors: [] };
  }
  const { parentNodeOf, isConnectedOf, closestOf, containsOf } = domIntrinsics();
  const field = editableFieldAt(hit);
  const invalidByType = new Map();
  for (let el = hit; el; el = parentNodeOf(el)) {
    if (!el.exactDrop || !isConnectedOf(el) || !el.exactDrop.allowed()) continue;
    if (retired?.has(el) || closestOf(el, '[data-exiting]')) continue;
    const res = evaluateOwner(el, hit, offer, logRefusal);
    for (const [ty, err] of res.invalidCustomByType ?? []) {
      if (!invalidByType.has(ty)) invalidByType.set(ty, err);
    }
    if (field && el !== field && containsOf(el, field) && res.fieldKeepsNative) continue;
    if (res.verdict === 'copy' && res.rule?.kind === 'tokens') {
      for (const it of offer?.items ?? []) {
        const outerWinner = winningCustomType(res.rule, it.custom_types ?? []);
        if (outerWinner != null) invalidByType.delete(outerWinner);
      }
    }
    return { ...res, invalidCustomErrors: [...new Set(invalidByType.values())] };
  }
  return { owner: null, verdict: 'cancel', rule: null, reject: [], fieldKeepsNative: false, provisionalFieldClaim: false, invalidCustomErrors: [...new Set(invalidByType.values())] };
}

/** Whether `node`, which declares `drop`, takes the drag of `event` (Copy verdict). */
export function takes(node, event) {
  const lift = event?.isTrusted !== false && !event?.exactProbe ? currentLift() : null;
  const offer = offerFromTransfer(event?.dataTransfer, lift);
  if (!offer.items.length) return false;
  return evaluateOwner(node, event.target, offer).verdict === 'copy';
}

/** A drop's plain text and its first link that is not a file (D1): `text/uri-list`'s first line that is neither a
 * comment nor a `file:` URL, nor one of `files`, the links of the files it delivers. A lone UTF-16 surrogate becomes
 * U+FFFD, since the runner reads Unicode text. */
export function words(dataTransfer, files = new Set()) {
  const url = (dataTransfer.getData('text/uri-list') || '').split(/\r?\n/).map((line) => line.trim())
    .find((line) => line && !line.startsWith('#') && !/^file:/i.test(line) && !files.has(line)) ?? '';
  const whole = (text) => text.toWellFormed?.() ?? text;
  return { text: whole(dataTransfer.getData('text/plain') || ''), url: whole(url) };
}

const ruleAllowsDirectories = (rule) =>
  !rule || rule.kind === 'omitted' || (rule.kind === 'tokens' && rule.tokens.some((tok) => tok.kind === 'files'));

/** Read the drop of `event` while it lasts and hand `deliver(files, text, url, types, items)` what arrived:
 * snapshots `dropAccept` + `dropReject` before reading/fetching/minting (D4), extracts custom `x-exact/*`
 * synchronously (D1), filters files by `dropAccept` before minting `doc:` handles, and retires `activeLift`
 * after synchronous extraction completes (D2). */
export function receive(event, glue, deliver, say, target = null, track = null) {
  const meta = event.exactDropMeta;
  const { rule, reject } = meta ?? readTargetPolicy(target);
  const dataTransfer = event.dataTransfer;
  let lift;
  if (meta) {
    lift = meta.lift;
  } else {
    const rawLift = event?.isTrusted !== false && !event?.exactProbe ? captureLiftForDrop() : null;
    lift = liftMatchesTransfer(rawLift, dataTransfer) ? rawLift : null;
  }
  let items, own, text, url, dropTypes, admittedCustom, handles, entries, files, filteredOwn;
  try {
    const dtTypes = [...(dataTransfer?.types ?? [])];
    const hasItems = dataTransfer?.items != null;
    const rawItems = hasItems ? [...dataTransfer.items] : [];
    const fileItems = rawItems.filter((item) => item.kind === 'file');
    const stringEntries = hasItems ? rawItems.filter((item) => item.kind === 'string') : [];
    const allDtFiles = [...(dataTransfer?.files ?? [])];
    // Each file item's own File: `files` lists only the items that have one (some browsers give a
    // folder none), so `files[i]` need not be item i's
    const itemFiles = fileItems.map((item) => item.getAsFile?.() ?? null);
    const allowFiles = ruleAllowsAnyFile(rule);
    const allowText = ruleAllowsText(rule);
    const allowUrl = ruleAllowsUrl(rule);
    // Only read `text/uri-list` for `ownFiles` when files or URLs are permitted (never on custom-only targets).
    own = !fileItems.length && !allDtFiles.length && (allowFiles || allowUrl) ? ownFiles(dataTransfer, lift) : [];

    const whole = (s) => s.toWellFormed?.() ?? s;
    text = allowText ? whole(dataTransfer.getData('text/plain') || '') : '';
    if (allowUrl) {
      // `drag-out.js` writes authored `url` first and shipped file hrefs after it; strip one matching
      // trailing entry per shipped file so an authored `url` equal to a shipped file URL is preserved.
      const ownCounts = new Map();
      for (const f of own) ownCounts.set(f.href, (ownCounts.get(f.href) ?? 0) + 1);
      const uriLines = (dataTransfer.getData('text/uri-list') || '')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      const keptUris = [];
      for (let i = uriLines.length - 1; i >= 0; i--) {
        const line = uriLines[i];
        const remaining = ownCounts.get(line) ?? 0;
        if (remaining > 0) ownCounts.set(line, remaining - 1);
        else keptUris.push(line);
      }
      keptUris.reverse();
      url = whole(keptUris.find((line) => !/^file:/i.test(line)) ?? '');
    } else {
      url = '';
    }

    // Synchronously capture custom string types strictly from `item.kind === "string"` carriers (D1).
    // Check UTF-8 byte limit BEFORE scanning for lone surrogates so oversized payloads fail in O(1).
    const stringCustomTypes = stringCustomTypesOf(dataTransfer);
    const winner = winningCustomType(rule, stringCustomTypes);
    admittedCustom = [];
    if (winner != null) {
      const rawVal = dataTransfer.getData(winner);
      if (typeof rawVal !== 'string' || utf8ByteLength(rawVal, MAX_CUSTOM_DATA_BYTES) > MAX_CUSTOM_DATA_BYTES) {
        say(`drop: custom drag data exceeds ${MAX_CUSTOM_DATA_BYTES} UTF-8 bytes`);
      } else if (!isWellFormedUnicode(rawVal)) {
        say('drop: custom drag data is not valid Unicode');
      } else {
        const { admitted } = filterAndBudgetCustomItems([{ index: 0, type: winner, data: rawVal }], reject);
        admittedCustom = admitted.map((it) => [it.index, it.type, it.data]);
      }
    }

    // Build target-independent release-time `e.types` from verified carrier metadata (D1, D4),
    // never dropping offered word types based on empty payload contents or disallowed channels.
    const hasTextCarrier =
      stringEntries.some((it) => it.type === 'text/plain') ||
      (!stringEntries.length && !fileItems.some((it) => it.type === 'text/plain') && dtTypes.includes('text/plain'));
    const rawHasUrlCarrier =
      stringEntries.some((it) => it.type === 'text/uri-list') ||
      (!stringEntries.length && !fileItems.some((it) => it.type === 'text/uri-list') && dtTypes.includes('text/uri-list'));
    const checkedOwn = !fileItems.length && !allDtFiles.length && (allowFiles || allowUrl);
    const liftOwnFiles = !fileItems.length && !allDtFiles.length
      ? (checkedOwn ? own : (lift?.filesMeta?.length ? lift.filesMeta : []))
      : [];
    const hasUrlCarrier = lift && typeof lift.hasUrl === 'boolean' && liftOwnFiles.length
      ? rawHasUrlCarrier && lift.hasUrl
      : rawHasUrlCarrier && (url !== '' || !liftOwnFiles.length);

    const dropOfferItems = [];
    if (fileItems.length) {
      for (let i = 0; i < fileItems.length; i++) {
        const isDir = isDirectoryItem(fileItems[i]);
        const f = itemFiles[i];
        const mime = isDir ? '' : (f ? mimeOfFile(f) : normalizeMime(fileItems[i].type || ''));
        dropOfferItems.push({
          has_text: false, has_url: false, has_file: true,
          file_mimes: mime ? [mime] : [], unknown_file_type: !isDir && !mime,
          provisional_uri_list: false, provisional_text_link: false,
          custom_types: [], local_custom_data: null,
        });
      }
    } else if (allDtFiles.length) {
      for (const f of allDtFiles) {
        const mime = mimeOfFile(f);
        dropOfferItems.push({
          has_text: false, has_url: false, has_file: true,
          file_mimes: mime ? [mime] : [], unknown_file_type: !mime,
          provisional_uri_list: false, provisional_text_link: false,
          custom_types: [], local_custom_data: null,
        });
      }
    } else if (liftOwnFiles.length) {
      for (const f of liftOwnFiles) {
        dropOfferItems.push({
          has_text: false, has_url: false, has_file: true,
          file_mimes: f.type ? [normalizeMime(f.type)] : [], unknown_file_type: !f.type,
          provisional_uri_list: false, provisional_text_link: false,
          custom_types: [], local_custom_data: null,
        });
      }
    }
    if (hasTextCarrier || hasUrlCarrier || stringCustomTypes.length) {
      dropOfferItems.push({
        has_text: hasTextCarrier,
        has_url: hasUrlCarrier,
        has_file: false,
        file_mimes: [],
        unknown_file_type: false,
        provisional_uri_list: false,
        provisional_text_link: false,
        custom_types: stringCustomTypes,
        local_custom_data: null,
      });
    }
    dropTypes = offerTypes(dropOfferItems);

    // Filter files against target's release snapshot BEFORE fetching own files or minting handles (D4).
    items = [];
    handles = [];
    entries = [];
    files = [];
    filteredOwn = [];
    if (allowFiles) {
      const allowDirs = ruleAllowsDirectories(rule);
      filteredOwn = own.filter((f) => ruleAllowsFile(rule, f.type, f.name ?? null));
      if (fileItems.length) {
        for (let i = 0; i < fileItems.length; i++) {
          const item = fileItems[i];
          const file = itemFiles[i];
          const entry = item.webkitGetAsEntry?.() ?? null;
          if (entry?.isDirectory) {
            if (!allowDirs) continue;
          } else {
            const mime = file ? mimeOfFile(file) : normalizeMime(item.type || '');
            if (!ruleAllowsFile(rule, mime, file?.name ?? null)) continue;
          }
          items.push(item);
          handles.push(item.getAsFileSystemHandle?.().catch(() => null) ?? null);
          entries.push(entry);
          files.push(file);
        }
      } else if (allDtFiles.length) {
        for (const file of allDtFiles) {
          if (!ruleAllowsFile(rule, mimeOfFile(file), file?.name ?? null)) continue;
          items.push(file);
          handles.push(null);
          entries.push(null);
          files.push(file);
        }
      }
    }
  } finally {
    if (meta) meta.retireLift?.();
    else if (lift) endLift(lift);
  }

  const outcome = globalThis[LAST_DROP_OUTCOME];
  const settle = (found, sync = false) => {
    const any = found.length > 0 || text !== '' || url !== '' || admittedCustom.length > 0;
    if (any) {
      // A drop action can retire its own taker inside delivery.
      event.exactDelivered = true;
      let ok;
      try {
        ok = deliver(found, text, url, dropTypes, admittedCustom) !== false;
      } catch (err) {
        event.exactDelivered = false;
        if (outcome) outcome.claimed = false;
        if (sync) {
          if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
          if (lift) lift.refusedOnDrop = true;
          lift = null;
        }
        try { event.exactLeave?.(); } catch {}
        throw err;
      }
      if (ok) {
        if (outcome) outcome.claimed = true;
        return;
      }
      event.exactDelivered = false;
    }
    if (outcome) outcome.claimed = false;
    if (sync) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      if (lift) lift.refusedOnDrop = true;
    }
    event.exactLeave?.();
    // Mark the refusal on the release's record so a driver reports it as the host's (LLP 1094.002 D6)
    if (outcome) outcome.refused = true;
    say(any ? 'drop: refused: the node it dropped on is gone' : 'drop: refused: nothing it carried arrived');
  };

  if (!items.length && !filteredOwn.length) {
    settle([], true);
    lift = null;
    const done = Promise.resolve();
    track?.(done);
    event.exactRelease?.();
    return done;
  }
  // Drop any local lift reference before starting asynchronous file reads so a stalled read cannot retain the source.
  lift = null;

  const targetLive = () => {
    const { isConnectedOf, closestOf } = domIntrinsics();
    return !target || (isConnectedOf(target, true) && !target.exactRetired && !closestOf(target, '[data-exiting]'));
  };
  const pendingVisit = event.exactWaits ? event.exactWaits() : targetLive;
  const allowDirs = ruleAllowsDirectories(rule);
  const pending = Promise.resolve(glue?.()).then(async (m) => {
    if (!m) return [];
    const ready = await Promise.all(handles);
    if (!pendingVisit()) return [];
    if (filteredOwn.length) {
      const offered = await Promise.all(filteredOwn.map(fetched));
      return pendingVisit() ? m.dropped([], offered, [], pendingVisit) : [];
    }
    // Filter out directories discovered only after `getAsFileSystemHandle` resolves when `rule` excludes them.
    const keptReady = [], keptFiles = [], keptEntries = [];
    for (let i = 0; i < files.length; i++) {
      if (ready[i]?.kind === 'directory' && !allowDirs) continue;
      keptReady.push(ready[i]);
      keptFiles.push(files[i]);
      keptEntries.push(entries[i]);
    }
    if (!keptFiles.length) return [];
    return pendingVisit() ? m.dropped(keptReady, keptFiles, keptEntries, pendingVisit) : [];
  })
    .catch((e) => { if (pendingVisit()) say(`drop: its files could not be read: ${e?.message ?? e}`); return []; })
    .then((found) => {
      if (!pendingVisit()) {
        if (outcome) outcome.claimed = false;
        return;
      }
      if (!found.length) say('drop: the browser handed over no file');
      settle(found);
    })
    .finally(() => {
      if (outcome) outcome.pending = null;
      event.exactLands?.();
    });
  if (outcome) outcome.pending = pending;
  track?.(pending);
  event.exactRelease?.();
  return pending;
}

/** A file of the page's own drag, read from the page's origin under the name and type the drag offers it as. */
async function fetched({ href, name, type }) {
  const response = await fetch(href);
  if (!response.ok) throw new Error(`${name}: ${response.status}`);
  return new File([await response.blob()], name, { type });
}

/** Whether `dt` carries any payload metadata (including unrecognized types such as `text/html`-only). */
export const hasTransferData = (dt) => Boolean((dt?.types?.length ?? 0) > 0 || (dt?.items?.length ?? 0) > 0);

/** Applies the HTML5 single-owner verdict for `dragenter` / `dragover` (LLP 1094.002 D3):
 * Copy -> preventDefault + dropEffect="copy" (unless `provisionalFieldClaim` preserves native field hover so
 * Chromium/WebKit still allow native text insertion if release rejects the provisional custom/file item);
 * Forbidden -> preventDefault + dropEffect="none"; Cancel -> neither. */
export function applyHoverVerdict(ev, evalResult) {
  if (ev.exactProbe) {
    ev.exactProbeVerdict = evalResult.verdict;
    ev.exactProbeField = Boolean(editableFieldAt(ev.target));
  }
  if (evalResult.verdict === 'copy') {
    if (evalResult.provisionalFieldClaim && !ev.exactProbe) return;
    ev.preventDefault?.();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'copy';
  } else if (evalResult.verdict === 'forbidden') {
    ev.preventDefault?.();
    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
  }
}

const PRE_INPUT_GUARD = Symbol.for('exact.preInputDropGuard');
const PRE_GLUE_GUARD = Symbol.for('exact.preGlueDropGuard');
const FULL_DROP_TRACKED = Symbol.for('exact.fullDropTracked');
const EARLY_STATE = Symbol.for('exact.earlyDragState');
const RETIRE_EARLY = Symbol.for('exact.retireEarlyDrag');
const LAST_DROP_OUTCOME = Symbol.for('exact.lastDropOutcome');
const DROP_RELEASE_ID = Symbol.for('exact.dropReleaseId');
const noteEarlyDragFault = () => { const o = globalThis[LAST_DROP_OUTCOME]; if (o) o.faulted = true; };
const setEarlyDropOutcome = (next) => {
  if (globalThis[DROP_RELEASE_ID] && globalThis[LAST_DROP_OUTCOME]?.faulted) next.faulted = true;
  return (globalThis[LAST_DROP_OUTCOME] = next);
};

const earlyStateOf = (doc) => (doc[EARLY_STATE] ??= { over: new Map(), waiting: new Map(), held: new Set(), heard: new Map(), hovering: new Set(), frame: 0, at: null, seen: 0, last: null, resume: null, owe: null });
const earlyDragBinding = (el) => el?.exactDrags ?? el?.exactEarlyDrags ?? null;
const earlyCanEnter = (el) => {
  const b = earlyDragBinding(el);
  const { isConnectedOf, closestOf } = domIntrinsics();
  return Boolean(b && isConnectedOf(el, true) && !el.exactRetired && !closestOf(el, '[data-exiting]') && b.allowed());
};
function earlyPointOf(ev) {
  return { clientX: ev.clientX, clientY: ev.clientY, shiftKey: Boolean(ev.shiftKey), ctrlKey: Boolean(ev.ctrlKey), altKey: Boolean(ev.altKey), metaKey: Boolean(ev.metaKey) };
}
function earlyTaken(el, point, types, answer = undefined) {
  const b = earlyDragBinding(el);
  const e = { ...point, ...(answer !== undefined ? { exactAnswer: answer } : {}), exactTypes: types ?? [] };
  e.exactLine = b?.capture?.(e);
  return e;
}
function earlyStopFrame(state) {
  if (state?.frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(state.frame);
  if (state) state.frame = 0;
}
function earlyCloseVisit(state, visit, e, leave, retiring = false) {
  const el = visit?.el;
  if (!el) return;
  visit.el = null;
  visit.claim = null;
  if (visit.leaveAt !== undefined && visit.leaveAt !== null) {
    const drops = state.waiting.get(el);
    if (drops) {
      drops.delete(visit);
      if (!drops.size) state.waiting.delete(el);
    }
    visit.leaveAt = null;
  } else if (visit.waitingEl) {
    const drops = state.waiting.get(visit.waitingEl);
    if (drops) {
      drops.delete(visit);
      if (!drops.size) state.waiting.delete(visit.waitingEl);
    }
    visit.waitingEl = null;
  }
  if (!visit.entered) return;
  const b = earlyDragBinding(el);
  const fire = leave && b?.kinds.get('dragleave');
  const { isConnectedOf } = domIntrinsics();
  const connected = retiring && isConnectedOf(el, true);
  return () => {
    if (fire && (connected || isConnectedOf(el, true))) return fire(e);
    b?.retainLeave?.(false);
  };
}
const earlyHasDropAccept = (el) => {
  const { hasAttr, getAttr } = domIntrinsics();
  return hasAttr(el, 'data-dropaccept') || getAttr(el, 'data-dropaccept') != null;
};
function earlyCrossings(state, target, evalResult, types, point) {
  const { nodeTypeOf, parentElOf, parentNodeOf, isConnectedOf } = domIntrinsics();
  const was = state.over;
  const now = new Map();
  const hit = nodeTypeOf(target) === 3 ? parentElOf(target) : target;
  for (let el = hit; el; el = parentNodeOf(el)) {
    if (!earlyCanEnter(el)) continue;
    if (earlyHasDropAccept(el) && !(evalResult.verdict === 'copy' && evalResult.owner === el)) continue;
    const visit = was.get(el) ?? { el, entered: false, types };
    visit.types = types;
    now.set(el, visit);
  }
  state.over = now;
  const records = [];
  for (const [el, visit] of now) {
    if (was.has(el)) continue;
    state.heard.delete(el);
    if (state.waiting.has(el)) state.held.add(el);
    else records.push(['dragenter', visit, earlyTaken(el, point, visit.types)]);
  }
  for (const [el, visit] of was) {
    if (now.has(el)) continue;
    state.heard.delete(el);
    const leaveTypes = types ?? visit.types;
    visit.types = leaveTypes;
    if (!state.held.delete(el)) records.push(['dragleave', visit, isConnectedOf(el, true) ? earlyTaken(el, point, leaveTypes) : null]);
  }
  return records;
}
function earlyHear(state, records) {
  let ranAny = false, threw = false, firstErr;
  for (const [kind, visit, e] of records) {
    const el = visit.el;
    if (!el) continue;
    try {
      if (kind === 'dragleave') {
        const end = earlyCloseVisit(state, visit, e, true);
        if (end) { if (end() === false) noteEarlyDragFault(); ranAny = true; }
      } else if (earlyCanEnter(el)) {
        const b = earlyDragBinding(el);
        visit.entered = true;
        b?.retainLeave?.(true);
        if (b?.kinds.get('dragenter')?.(e) === false) noteEarlyDragFault();
        ranAny = true;
      } else if (state.over.get(el) === visit) {
        state.over.delete(el);
      }
    } catch (err) {
      if (!threw) { threw = true; firstErr = err; }
    }
  }
  if (threw) throw firstErr;
  return ranAny;
}
function earlySyncOver(state, target, evalResult, types, point) {
  return earlyHear(state, earlyCrossings(state, target, evalResult, types, point));
}
function earlyClearOver(state, point, leave = true) {
  earlyStopFrame(state);
  const was = state.over;
  state.over = new Map();
  state.heard.clear();
  state.last = null;
  if (!was.size) return;
  const { isConnectedOf } = domIntrinsics();
  const ends = [];
  for (const [el, visit] of was) {
    if (state.held.delete(el)) continue;
    ends.push(earlyCloseVisit(state, visit, isConnectedOf(el, true) && point ? earlyTaken(el, point, visit.types) : null, leave));
  }
  let threw = false, firstErr;
  for (const end of ends) {
    try { if (end?.() === false) noteEarlyDragFault(); } catch (err) { if (!threw) { threw = true; firstErr = err; } }
  }
  if (threw) throw firstErr;
}

/** Installs a synchronous document-level drop-verdict guard from the moment the first `drop` or drag-hover target
 * mounts until `documents-glue.js` finishes loading and calls `stopPreGlueDropGuard(doc)`, so mounted fields with
 * `dropAccept="none"` (or targets whose `dragenter`/`dragover` updates `dropAccept`) enforce verdicts during startup (LLP 1094.002 D3). */
export function installPreGlueDropGuard(doc = globalThis.document, logRefusal = null, logDrop = null) {
  if (!doc || typeof doc.addEventListener !== 'function' || doc[FULL_DROP_TRACKED] || doc[PRE_GLUE_GUARD]) return;
  doc[PRE_INPUT_GUARD]?.abort();
  delete doc[PRE_INPUT_GUARD];
  const state = earlyStateOf(doc);
  earlyStopFrame(state);
  globalThis[RETIRE_EARLY] = (el) => {
    const visit = state.over.get(el);
    state.over.delete(el);
    state.held.delete(el);
    state.heard.delete(el);
    for (const drop of [...(state.waiting.get(el) ?? [])]) {
      const end = earlyCloseVisit(state, drop, drop.leaveAt, !drop.claim?.exactDelivered, true);
      if (end) queueMicrotask(end);
    }
    if (visit) {
      const point = state.at ?? state.last?.at ?? null;
      const end = earlyCloseVisit(state, visit, visit.entered && point ? earlyTaken(el, point, visit.types) : null, true, true);
      if (end) queueMicrotask(end);
    }
  };
  const controller = new AbortController();
  doc[PRE_GLUE_GUARD] = controller;
  const { signal } = controller;
  const earlyLook = () => {
    state.frame = 0;
    const last = state.last;
    if (!last?.at || !last.offer || !(state.over.size || last)) return;
    const point = last.at;
    const { isConnectedOf, elementFromPointOf } = domIntrinsics();
    if (last.ref && !isConnectedOf(last.ref.deref()) && performance.now() - (state.seen ?? 0) > 1000) {
      earlyClearOver(state, point, true);
      return;
    }
    const hit = elementFromPointOf(doc, point.clientX, point.clientY) ?? (typeof doc.elementFromPoint === 'function' ? null : last.ref?.deref());
    const res = hit ? evaluateAt(hit, last.offer, null, logRefusal) : { owner: null, verdict: 'cancel', rule: null, reject: [] };
    const taker = res.verdict === 'copy' ? res.owner : null;
    const types = last.offer.types ?? [];
    const crossed = earlyCrossings(state, hit, res, types, point);
    const records = [...state.over.keys()].filter((el) => !state.held.has(el) && earlyDragBinding(el)?.kinds.has('dragover')).map((el) => {
      const e = earlyTaken(el, point, types, taker === el ? 'copy' : 'none');
      return [el, e, JSON.stringify([e.exactLine, e.clientX, e.clientY, e.shiftKey, e.ctrlKey, e.altKey, e.metaKey, e.exactAnswer, e.exactTypes])];
    });
    earlyHear(state, crossed);
    for (const [el, e, record] of records) {
      if (!state.over.has(el) || state.held.has(el) || !earlyCanEnter(el) || state.heard.get(el) === record) continue;
      state.heard.set(el, record);
      if (earlyDragBinding(el)?.kinds.get('dragover')?.(e) === false) noteEarlyDragFault();
    }
    earlyOwe();
  };
  const earlyOwe = (force = false) => {
    if (state.frame || typeof requestAnimationFrame !== 'function' || !(state.over.size || state.last)) return;
    const { isConnectedOf, querySelOf } = domIntrinsics();
    let needs = force;
    if (!needs && state.hovering) {
      for (const ref of state.hovering) {
        const el = ref.deref();
        if (!el) state.hovering.delete(ref);
        else if (isConnectedOf(el, true)) { needs = true; break; }
      }
    }
    if (!needs) {
      for (const el of state.over.keys()) {
        if (earlyDragBinding(el)?.kinds.has('dragover')) { needs = true; break; }
      }
    }
    if (!needs && querySelOf(doc, '[data-dropaccept],[data-dropreject],[data-springload]:not([data-springload="false"])')) {
      needs = true;
    }
    if (needs) state.frame = requestAnimationFrame(earlyLook);
  };
  state.owe = earlyOwe;
  const resumeLocal = (fallbackPoint = null) => {
    const last = state.last;
    const point = last?.at ?? fallbackPoint;
    let owed = [];
    if (state.over.size && point) {
      const { elementFromPointOf } = domIntrinsics();
      const hit = elementFromPointOf(doc, point.clientX, point.clientY) ?? (typeof doc.elementFromPoint === 'function' ? null : last?.ref?.deref());
      const res = hit && last?.offer ? evaluateAt(hit, last.offer, null, logRefusal) : { owner: null, verdict: 'cancel', rule: null, reject: [] };
      owed = earlyCrossings(state, hit, res, last?.offer?.types ?? null, point);
    }
    for (const [el, visit] of [...state.over]) {
      if (state.waiting.has(el) || !state.held.delete(el)) continue;
      if (earlyCanEnter(el) && (!earlyHasDropAccept(el) || last?.offer)) {
        owed.push(['dragenter', visit, point ? earlyTaken(el, point, visit.types) : { exactTypes: visit.types }]);
      } else {
        state.over.delete(el);
      }
    }
    earlyHear(state, owed);
    earlyOwe();
  };
  state.resume = resumeLocal;
  const onHover = (ev) => {
    const lift = ev.isTrusted !== false && !ev.exactProbe ? currentLift() : null;
    const offer = offerFromTransfer(ev.dataTransfer, lift, false, ev.exactProbe ? (ev.exactProbeFiles ?? true) : false);
    if (!offer.items.length) {
      if (hasTransferData(ev.dataTransfer)) {
        const res = evaluateAt(ev.target, offer, null, logRefusal);
        if (res.verdict === 'forbidden') {
          applyHoverVerdict(ev, res);
          if (ev.type === 'dragover' && !ev.exactProbe) setEarlyDropOutcome({ hoverVerdict: 'forbidden', dropped: false, claimed: false, tracked: true, pending: null });
        }
      }
      return;
    }
    const res = evaluateAt(ev.target, offer, null, logRefusal);
    if (ev.exactProbe) {
      applyHoverVerdict(ev, res);
      return;
    }
    const point = earlyPointOf(ev);
    state.at = point;
    state.seen = performance.now();
    state.last = { ref: ev.target ? new WeakRef(ev.target) : null, at: point, offer };
    const enteredAny = earlySyncOver(state, ev.target, res, offer.types, point);
    const finalRes = enteredAny ? evaluateAt(ev.target, offer, null, logRefusal) : res;
    applyHoverVerdict(ev, finalRes);
    if (ev.type === 'dragover') setEarlyDropOutcome({ hoverVerdict: finalRes.verdict, dropped: false, claimed: false, tracked: true, pending: null });
    earlyOwe();
  };
  doc.addEventListener('dragenter', onHover, { capture: true, signal });
  doc.addEventListener('dragover', onHover, { capture: true, signal });
  doc.addEventListener('dragleave', (ev) => {
    const last = state.last;
    if (!last?.ref || ev.target !== last.ref.deref()) return;
    earlyClearOver(state, earlyPointOf(ev), true);
  }, { capture: true, signal });
  doc.addEventListener('dragend', () => earlyClearOver(state, state.last?.at ?? null, true), { capture: true, signal });
  doc.addEventListener('drop', (ev) => {
    if (ev.exactProbe) return;
    // A drop seen here is recorded as one before anything returns early, so the last hover's verdict never stands for it (LLP 1094.002 D6)
    setEarlyDropOutcome({ hoverVerdict: null, dropped: true, claimed: false, tracked: true, pending: null });
    const point = earlyPointOf(ev);
    let rawLift = ev.isTrusted !== false ? captureLiftForDrop() : null;
    let dropOffer = offerFromTransfer(ev.dataTransfer, rawLift, true);
    let verifiedLift = dropOffer.localProvenance ? rawLift : null;
    rawLift = null;
    if (!dropOffer.items.length) {
      if (hasTransferData(ev.dataTransfer)) {
        const res = evaluateAt(ev.target, dropOffer, null, logRefusal);
        if (res.verdict === 'forbidden') {
          const dropRecord = setEarlyDropOutcome({ hoverVerdict: 'forbidden', dropped: true, claimed: false, tracked: true, pending: null });
          if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
          if (verifiedLift) { verifiedLift.refusedOnDrop = true; endLift(verifiedLift); verifiedLift = null; }
          ev.preventDefault?.();
          ev.stopPropagation?.();
          earlyClearOver(state, point, true);
          if (!dropRecord.faulted) dropRecord.refused = true;
        }
      }
      dropOffer = null;
      return;
    }
    const res = evaluateAt(ev.target, dropOffer, null, logRefusal);
    if (res.invalidCustomErrors?.length) {
      for (const err of res.invalidCustomErrors) {
        if (logDrop) logDrop(err);
        else logRefusal?.(ev, err);
      }
    }
    const taker = res.verdict === 'copy' ? res.owner : null;
    ev.exactDropAt = { el: taker, line: taker?.exactDrop.capture?.(ev) };
    const meta = { rule: res.rule, reject: res.reject, types: dropOffer.types, lift: verifiedLift, retireLift: null };
    const offerTypesList = dropOffer.types;
    const offerHasText = dropOffer.items.some((it) => it.has_text);
    const offerFileCount = ev.dataTransfer?.files?.length || dropOffer.items.filter((it) => it.has_file).length;
    dropOffer = null;
    meta.retireLift = () => {
      const l = verifiedLift;
      verifiedLift = null;
      meta.lift = null;
      if (l) endLift(l);
    };
    ev.exactDropMeta = meta;
    earlyStopFrame(state);
    state.at = point;
    state.seen = performance.now();
    if (res.verdict === 'forbidden') {
      if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'none';
      if (verifiedLift) verifiedLift.refusedOnDrop = true;
      ev.preventDefault?.();
      ev.stopPropagation?.();
    } else if (res.verdict === 'cancel' && res.owner && !res.fieldKeepsNative && verifiedLift) {
      verifiedLift.refusedOnDrop = true;
    }
    // Mirror documents-glue.js release order (D3): capture all crossings and every visit's leave record
    // BEFORE any handler runs, defer non-owner leaves until after taker claims, then dispatch enters/leaves.
    const rawRecords = earlyCrossings(state, ev.target, res, offerTypesList, point);
    const nativeFileInput = fileInputAt(ev.target);
    const nativeFieldKeeps = !taker && res.verdict === 'cancel'
      && ((Boolean(editableFieldAt(ev.target)) && offerHasText)
        || (Boolean(nativeFileInput) && offerFileCount > 0 && (Boolean(nativeFileInput.multiple) || offerFileCount === 1)));
    // `refused` and `faulted` (a crossing or leave of this release threw or failed to commit, which no driver counts as a refusal) come later
    const dropRecord = setEarlyDropOutcome({ hoverVerdict: res.verdict, dropped: true, claimed: nativeFieldKeeps, tracked: true, pending: null });
    const { containsOf, isConnectedOf, closestOf } = domIntrinsics();
    const records = [], deferredLeaves = [];
    for (const rec of rawRecords) {
      const el = rec[1]?.el;
      if (
        rec[0] === 'dragleave'
        && el
        && (
          (taker && el !== taker && (containsOf(el, taker) || containsOf(el, ev.target) || (containsOf(taker, el) && !earlyCanEnter(el))))
          || (nativeFieldKeeps && containsOf(el, ev.target))
        )
      ) {
        deferredLeaves.push(rec);
      } else {
        records.push(rec);
      }
    }
    for (const [el, visit] of [...state.over]) {
      if (state.held.delete(el)) {
        if (earlyCanEnter(el)) records.push(['dragenter', visit, earlyTaken(el, point, visit.types)]);
        else state.over.delete(el);
      }
    }
    let pending = [...state.over.values()];
    for (const visit of pending) {
      const el = visit.el;
      let drops = state.waiting.get(el);
      if (!drops) state.waiting.set(el, drops = new Set());
      drops.add(visit);
      visit.waitingEl = el;
      if (el === taker) visit.claim = ev;
      visit.leaveAt = isConnectedOf(el, true) ? earlyTaken(el, point, visit.types) : null;
      state.heard.delete(el);
    }
    for (const [, visit, leaveAt] of deferredLeaves) {
      const el = visit.el;
      let drops = state.waiting.get(el);
      if (!drops) state.waiting.set(el, drops = new Set());
      drops.add(visit);
      visit.waitingEl = el;
      visit.leaveAt = leaveAt;
      pending.push(visit);
    }
    state.over = new Map();
    state.last = null;
    let waits = false;
    const finish = (visits, leave) => {
      const ends = visits.map((visit) => earlyCloseVisit(state, visit, visit.leaveAt, leave));
      let threw = false, faulted = false, firstErr;
      for (const end of ends) {
        try { if (end?.() === false) faulted = true; } catch (err) { faulted = true; if (!threw) { threw = true; firstErr = err; } }
      }
      if (faulted) dropRecord.faulted = true;
      return threw ? { firstErr } : null;
    };
    const settle = (leave) => {
      if (!pending) return;
      const all = pending;
      pending = null;
      if (!all.length || all.some((v) => v.el)) {
        const failed = finish(all, leave);
        state.resume?.(point);
        if (failed) { dropRecord.faulted = true; throw failed.firstErr; }
      }
    };
    ev.exactRelease = () => {
      if (!pending) return;
      const others = pending.filter((visit) => visit.el && visit.el !== taker);
      if (!others.length) return;
      pending = pending.filter((visit) => visit.el === taker);
      const leaving = others.map((visit) => visit.el);
      const failed = finish(others, true);
      if (leaving.some((el) => state.held.has(el) && !state.waiting.has(el))) state.resume?.(point);
      if (failed) { dropRecord.faulted = true; throw failed.firstErr; }
    };
    ev.exactLeave = () => settle(true);
    ev.exactWaits = () => {
      waits = true;
      return () => pending !== null && Boolean(taker && isConnectedOf(taker, true) && !taker.exactRetired && !closestOf(taker, '[data-exiting]'));
    };
    ev.exactLands = () => settle(false);
    const refused = res.verdict === 'forbidden' || (res.verdict === 'cancel' && res.owner && !res.fieldKeepsNative);
    let hearThrew = false, hearErr;
    try { earlyHear(state, records); } catch (err) { hearThrew = true; hearErr = err; dropRecord.faulted = true; }
    if (refused) {
      meta.retireLift();
      try { settle(true); } catch (err) { if (!hearThrew) { hearThrew = true; hearErr = err; } }
      // The release's record says the page refused it only once its leaves went out without faulting (LLP 1094.002 D6)
      if (!hearThrew && !dropRecord.faulted && res.verdict === 'forbidden') dropRecord.refused = true;
    } else {
      setTimeout(() => {
        meta.retireLift();
        if (!ev.exactTaken) ev.exactLeave();
        else if (!waits) settle(false);
      });
    }
    if (hearThrew) throw hearErr;
  }, { capture: true, signal });
  if (state.over.size || state.last) earlyOwe();
}

/** Hands document-level drop-verdict ownership from the pre-glue guard to `documents-glue.js`, returning
 * any in-flight early hover/pending-drop state so `documents-glue.js` inherits active visits without duplicate enters. */
export function stopPreGlueDropGuard(doc = globalThis.document) {
  if (!doc) return null;
  doc[FULL_DROP_TRACKED] = true;
  doc[PRE_INPUT_GUARD]?.abort();
  delete doc[PRE_INPUT_GUARD];
  doc[PRE_GLUE_GUARD]?.abort();
  delete doc[PRE_GLUE_GUARD];
  delete globalThis[RETIRE_EARLY];
  const state = doc[EARLY_STATE];
  earlyStopFrame(state);
  if (state) { state.owe = null; state.resume = null; }
  delete doc[EARLY_STATE];
  return state && (state.over.size || state.waiting.size || state.held.size || state.last) ? state : null;
}

/** A drag's event at `el`, a node of the wasm target (input-glue.js `mouse`), which `fire(kind, line)` dispatches:
 * `dragenter` (55) and `dragover` (71) carry the record and `types` documents-glue.js took before any handler of
 * their step ran (`exactLine`, `exactTypes`), and `drop` (38) goes only to the target the single owner chose at
 * release (`exactDropAt`) with the 5-element JSON array `[files, text, url, types, items]`. */
export function dragEvent(kind, el, e, { fire, line, live, track, glue, say }) {
  if (kind === 'dragenter') return fire(55, `${e.exactLine ?? line(el, e)}\n${JSON.stringify(e.exactTypes ?? [])}`);
  else if (kind === 'dragover-heard') return fire(71, `${e.exactLine ?? line(el, e)}\n${e.exactAnswer}\n${JSON.stringify(e.exactTypes ?? [])}`);
  else if (kind !== 'drop') return false;
  else if (e.exactDropAt ? e.exactDropAt.el === el : takes(el, e)) {
    e.preventDefault(); e.stopPropagation(); e.exactTaken = true;
    const at = e.exactDropAt?.line ?? line(el, e);
    receive(e, glue, (found, text, url, types, items) => live() && (fire(38, `${at}\n${JSON.stringify([found, text, url, types, items])}`), true), say, el, track);
  }
  return true;
}
