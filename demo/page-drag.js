// @ref LLP 1094.001 D3, LLP 1094.002 D2, D4 — the drag this page began, for
// hover provenance (`dropReject` and own-source self-hover) and drops in this
// page. A browser hands a page's own drag its shipped files as links alone
// (drag-out.js: their bytes cannot be read inside `dragstart`), and hides
// `dataTransfer.getData()` during hover, so same-page hover and drop consult
// this provisional realm-scoped `activeLift` snapshot.
//
// State lives on a shared realm symbol so the WASM host's self-contained
// `drag-out.js` bundle and the unbundled `documents-glue.js`/`drag-in.js`
// modules always observe the exact same active lift within one document realm,
// while cross-tab drags share no JS memory and follow the external rule.

import { isValidCustomType } from './drag-accept.js';

const STATE_KEY = Symbol.for('exact.pageDrag');
const state = () => (globalThis[STATE_KEY] ??= { activeLift: null });

/** Begins tracking a provisional same-page lift (called in capture `dragstart`).
 * Replaces any prior lift cleanly and schedules post-dispatch cancellation check. */
export function beginLift(lift) {
  endLift();
  if (!lift) return;
  state().activeLift = lift;
  if (lift.startEvent && !lift.confirmed) {
    setTimeout(() => confirmActiveLift(lift), 0);
  }
}

/** Confirms that the active provisional lift was not cancelled or intercepted
 * (`stopPropagation()` skipping document bubble payload restoration) during
 * `dragstart` dispatch. If cancelled or un-restored, clears `activeLift` and
 * runs its cleanup immediately. Returns the confirmed lift or `null`. */
export function confirmActiveLift(expected = null) {
  const s = state();
  const lift = s.activeLift;
  if (!lift || (expected && lift !== expected)) return lift;
  if (lift.confirmed) return lift;
  if (lift.startEvent?.defaultPrevented || (lift.startEvent && !lift.restored)) {
    endLift(lift);
    return null;
  }
  lift.confirmed = true;
  lift.startEvent = null;
  return lift;
}

/** Returns the active same-page lift after verifying post-dispatch confirmation, or `null`. */
export function currentLift() {
  return confirmActiveLift();
}

/** Validates and captures the active same-page lift for a `drop` event without
 * retiring it yet, so synchronous drop extraction (`ownFiles`, provenance) can
 * inspect it before calling `endLift(lift)`. */
export function captureLiftForDrop() {
  return confirmActiveLift();
}

/** Retires the active same-page lift (or only `expected` if provided) and runs
 * its cleanup (removing its one-shot `source` `dragend` and `blur` listeners). */
export function endLift(expected = null) {
  const s = state();
  const lift = s.activeLift;
  if (!lift || (expected && lift !== expected)) return;
  s.activeLift = null;
  const cleanup = lift.cleanup;
  lift.startEvent = null;
  lift.source = null;
  lift.node = null;
  lift.presenterId = null;
  lift.cleanup = null;
  cleanup?.();
}

/** Whether `el` is the exact `(presenterId, nodeId, incarnation)` source node of `lift`. */
export function isSameLiftSource(lift, el) {
  if (!lift || !el || lift.node == null) return false;
  if (el !== lift.node) return false;
  if (lift.presenterId != null && el.ownerDocument != null && lift.presenterId !== el.ownerDocument) return false;
  if (lift.nodeId != null && el.dataset?.view !== lift.nodeId) return false;
  return (lift.incarnation ?? 0) === (el.exactIncarnation ?? 0);
}

/** Whether `lift` matches `dataTransfer` during hover without calling `getData()`. */
export function liftMatchesTransfer(lift, dataTransfer) {
  if (!lift || !dataTransfer) return false;
  const allowed = dataTransfer.effectAllowed;
  // `drag-out.js` always sets `effectAllowed = 'copy'`.
  if (allowed && allowed !== 'copy' && allowed !== 'uninitialized') return false;
  const types = [...(dataTransfer.types ?? [])];
  const hasItems = dataTransfer.items != null;
  const rawItems = hasItems ? [...dataTransfer.items] : [];
  // A drag begun by `drag-out.js` never populates native OS `Files` items.
  if (types.includes('Files') || rawItems.some((it) => it.kind === 'file')) return false;
  if (lift.hasText && !types.includes('text/plain')) return false;
  if ((lift.hasUrl || lift.filesMeta?.length) && !types.includes('text/uri-list')) return false;
  const customStrings = hasItems
    ? rawItems.filter((it) => it?.kind === 'string' && isValidCustomType(it.type)).map((it) => it.type)
    : [];
  if (lift.customType) {
    if (!customStrings.includes(lift.customType)) return false;
    if (customStrings.some((ty) => ty !== lift.customType)) return false;
  } else {
    if (customStrings.length > 0 || types.some((ty) => isValidCustomType(ty))) return false;
  }
  return true;
}

/** Backwards-compatible helper: records a confirmed same-page lift carrying `list` files. */
export function began(list) {
  if (list?.length) {
    beginLift({
      startEvent: null,
      confirmed: true,
      source: null,
      node: null,
      presenterId: null,
      nodeId: null,
      incarnation: 0,
      hasUrl: null,
      filesMeta: list,
      customType: null,
      customData: null,
      cleanup: null,
    });
  } else {
    endLift();
  }
}

/** Backwards-compatible helper: ends the active same-page drag. */
export function ended() {
  endLift();
}

/** The files of the page's own drag, when `dataTransfer` is that drag: it carries
 * each of the files' links (another app's drop carries none of them). Call only
 * during `drop` (never during hover, where HTML protected mode hides `getData`). */
export function ownFiles(dataTransfer, lift = confirmActiveLift()) {
  const files = lift?.filesMeta;
  if (!files?.length) return [];
  const links = new Set((dataTransfer?.getData?.('text/uri-list') || '').split(/\r?\n/).map((line) => line.trim()));
  return files.every((file) => links.has(file.href)) ? files : [];
}
