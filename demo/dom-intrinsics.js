// Intrinsic DOM getters and host-helper tag shared by the file drop guard (`drag-input.js`)
// and drag crossings (`drag-in.js`, `documents-glue.js`) so foreign/hatch markup cannot
// shadow Document or Element properties by `name` or `id`.

export const HOST_HELPER = Symbol.for('exact.hostHelper');

let cached;
export function domIntrinsics() {
  if (cached) return cached;
  const own = (proto, name) => {
    const d = proto && Object.getOwnPropertyDescriptor(proto, name);
    return d && Function.prototype.call.bind(d.get ?? d.value);
  };
  const elProto = typeof Element === 'function' ? Element.prototype : null;
  const htmlElProto = typeof HTMLElement === 'function' ? HTMLElement.prototype : null;
  const nodeProto = typeof Node === 'function' ? Node.prototype : null;
  const docProto = typeof Document === 'function' ? Document.prototype : null;
  const shadowProto = typeof ShadowRoot === 'function' ? ShadowRoot.prototype : null;

  const ownTag = own(elProto, 'localName');
  const ownNs = own(elProto, 'namespaceURI');
  const ownHas = own(elProto, 'hasAttribute');
  const ownGet = own(elProto, 'getAttribute');
  const ownMatches = own(elProto, 'matches');
  const ownClosest = own(elProto, 'closest');
  const ownFirstElChild = own(elProto, 'firstElementChild');
  const ownEditable = own(htmlElProto, 'isContentEditable');
  const ownEditableMode = own(htmlElProto, 'contentEditable');
  const ownNodeType = own(nodeProto, 'nodeType');
  const ownConnected = own(nodeProto, 'isConnected');
  const ownParentEl = own(nodeProto, 'parentElement');
  const ownParentNode = own(nodeProto, 'parentNode');
  const ownContains = own(nodeProto, 'contains');
  const ownRootNode = own(nodeProto, 'getRootNode');
  const ownOwnerDoc = own(nodeProto, 'ownerDocument');
  const ownShadowHost = own(shadowProto, 'host');
  const ownHtml = own(docProto, 'documentElement');
  const ownBody = own(docProto, 'body');
  const ownWindow = own(docProto, 'defaultView');
  const ownQuerySelector = own(docProto, 'querySelector');
  const ownElementFromPoint = own(docProto, 'elementFromPoint') ?? own(shadowProto, 'elementFromPoint');

  const isNode = node => nodeProto != null && node instanceof Node;
  const isElInstance = node => elProto != null && node instanceof Element;
  const isHtmlEl = el => htmlElProto != null && el instanceof HTMLElement;
  const isDoc = doc => docProto != null && doc instanceof Document;

  const nodeTypeOf = node => (ownNodeType && isNode(node) ? ownNodeType(node) : node?.nodeType);
  const isEl = node => nodeTypeOf(node) === 1;
  const isConnectedOf = (node, whenMissing = false) =>
    (ownConnected && isNode(node) ? ownConnected(node) : node?.isConnected ?? whenMissing);
  const tagOf = el => (ownTag && isElInstance(el) ? ownTag(el) : typeof el?.localName === 'string' ? el.localName : '');
  const nsOf = el => (ownNs && isElInstance(el) ? ownNs(el) : el?.namespaceURI ?? null);
  const hasAttr = (el, name) => (ownHas && isElInstance(el) ? ownHas(el, name) : typeof el?.hasAttribute === 'function' && el.hasAttribute(name));
  const getAttr = (el, name) => (ownGet && isElInstance(el) ? ownGet(el, name) : typeof el?.getAttribute === 'function' ? el.getAttribute(name) : null);
  const matchesSel = (el, sel) => (ownMatches && isElInstance(el) ? ownMatches(el, sel) : typeof el?.matches === 'function' && el.matches(sel));
  const closestOf = (el, sel) => (ownClosest && isElInstance(el) ? ownClosest(el, sel) : typeof el?.closest === 'function' ? el.closest(sel) : null);
  const firstElChildOf = el => (ownFirstElChild && isElInstance(el) ? ownFirstElChild(el) : el?.firstElementChild ?? null);
  const parentElOf = el => (ownParentEl && isNode(el) ? ownParentEl(el) : el?.parentElement ?? null);
  const parentNodeOf = el => (ownParentNode && isNode(el) ? ownParentNode(el) : el?.parentNode ?? null);
  const containsOf = (el, other) => (ownContains && isNode(el) ? (isNode(other) && ownContains(el, other)) : typeof el?.contains === 'function' && el.contains(other));
  const rootNodeOf = el => (ownRootNode && isNode(el) ? ownRootNode(el) : typeof el?.getRootNode === 'function' ? el.getRootNode() : null);
  const ownerDocOf = el => (ownOwnerDoc && isNode(el) ? ownOwnerDoc(el) : el?.ownerDocument ?? null);
  const shadowHostOf = root => (ownShadowHost && shadowProto != null && root instanceof ShadowRoot ? ownShadowHost(root) : root?.host ?? null);
  const htmlOf = doc => (ownHtml && isDoc(doc) ? ownHtml(doc) : doc?.documentElement);
  const bodyOf = doc => (ownBody && isDoc(doc) ? ownBody(doc) : doc?.body);
  const windowOf = doc => (ownWindow && isDoc(doc) ? ownWindow(doc) : doc?.defaultView);
  const querySelOf = (doc, sel) => (ownQuerySelector && isDoc(doc) ? ownQuerySelector(doc, sel) : typeof doc?.querySelector === 'function' ? doc.querySelector(sel) : null);
  const elementFromPointOf = (doc, x, y) =>
    (ownElementFromPoint && isDoc(doc) ? ownElementFromPoint(doc, x, y) : typeof doc?.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null);
  const editableOf = el => (ownEditable && isHtmlEl(el) ? ownEditable(el) : el?.isContentEditable);
  const editableModeOf = el => (ownEditableMode && isHtmlEl(el) ? ownEditableMode(el) : el?.contentEditable);

  return (cached = {
    isEl, isHtmlEl, nodeTypeOf, isConnectedOf, tagOf, nsOf, hasAttr, getAttr, matchesSel, closestOf,
    firstElChildOf, parentElOf, parentNodeOf, containsOf, rootNodeOf, ownerDocOf, shadowHostOf,
    htmlOf, bodyOf, windowOf, querySelOf, elementFromPointOf, editableOf, editableModeOf,
  });
}
