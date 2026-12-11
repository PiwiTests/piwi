/**
 * The page's modal dialogs, those in its open shadow roots (a web component's) with those of the document. While a
 * surface follows them, a watch keeps the open shadow roots and the dialogs they hold: each root found as the watch
 * starts, in a subtree the page adds, on the way of a focus, or anew as a watched `open` attribute changes (a shadow
 * root attached to an element already in the page, a custom element defined late, makes no change the watch sees, and
 * a modal dialog takes the focus as it opens). A closed shadow root stays out of reach.
 */

const WATCHED: MutationObserverInit = { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] };

let observer: MutationObserver | null = null;
const roots = new Set<ShadowRoot>();
const shadowDialogs = new Set<Element>();
const listeners = new Set<() => void>();
let pageDialogs: HTMLCollectionOf<HTMLDialogElement> | null = null;

function isElement(node: Node): node is Element {
  return node.nodeType === Node.ELEMENT_NODE;
}

function isShadowRoot(node: unknown): node is ShadowRoot {
  return !!node && (node as Node).nodeType === Node.DOCUMENT_FRAGMENT_NODE && !!(node as ShadowRoot).host;
}

/** The open shadow roots in `node`'s tree, nested ones included. */
function openShadowRoots(node: Node): ShadowRoot[] {
  if (!isElement(node) && node.nodeType !== Node.DOCUMENT_NODE && !isShadowRoot(node)) return [];
  const found: ShadowRoot[] = [];
  const elements = Array.from((node as ParentNode).querySelectorAll('*'));
  for (const el of isElement(node) ? [node, ...elements] : elements) {
    if (el.shadowRoot) found.push(el.shadowRoot, ...openShadowRoots(el.shadowRoot));
  }
  return found;
}

/** The node `node` shows in: its slot, its parent, or the host of its shadow root. */
function composedParent(node: Node): Node | null {
  return (node as Element).assignedSlot ?? node.parentNode ?? (isShadowRoot(node) ? node.host : null);
}

/** Whether `node` shows inside `ancestor`, across shadow roots and slots. */
export function composedContains(ancestor: Node, node: Node | null): boolean {
  for (let n = node; n; n = composedParent(n)) if (n === ancestor) return true;
  return false;
}

/** The element that holds the focus of `doc` (this page's by default), inside the open shadow roots it is in. */
export function deepActiveElement(doc: Document = document): Element | null {
  let active = doc.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

/** Watches the roots of `list` not watched yet, with the dialogs they hold; whether there was one. */
function adopt(list: Iterable<ShadowRoot>): boolean {
  let added = false;
  for (const root of list) {
    if (roots.has(root)) continue;
    roots.add(root);
    observer?.observe(root, WATCHED);
    for (const dialog of Array.from(root.querySelectorAll('dialog'))) shadowDialogs.add(dialog);
    added = true;
  }
  return added;
}

function notify(): void {
  for (const listener of listeners) listener();
}

/**
 * Finds the page's open shadow roots anew: watches those not watched yet, and lets go of those no longer in the page
 * with their dialogs.
 */
function rescan(): void {
  const found = new Set(openShadowRoots(document));
  for (const root of roots) {
    if (found.has(root)) continue;
    roots.delete(root);
    for (const dialog of shadowDialogs) if (dialog.getRootNode() === root) shadowDialogs.delete(dialog);
  }
  adopt(found);
}

function onRecords(records: MutationRecord[]): void {
  // A dialog that opens or closes may be in a shadow root the watch has not found yet.
  if (records.some((record) => record.type === 'attributes')) rescan();
  for (const record of records) {
    for (const node of Array.from(record.addedNodes)) {
      if (!isElement(node)) continue;
      adopt(openShadowRoots(node));
      if (!isShadowRoot(node.getRootNode())) continue;
      if (node.localName === 'dialog') shadowDialogs.add(node);
      for (const dialog of Array.from(node.querySelectorAll('dialog'))) shadowDialogs.add(dialog);
    }
  }
  notify();
}

function onFocus(event: Event): void {
  if (adopt(event.composedPath().filter(isShadowRoot))) notify();
}

/**
 * Calls `onChange` on each change that can open, close or move a modal dialog of the page, until the returned function
 * is called.
 */
export function followPageModals(onChange: () => void): () => void {
  listeners.add(onChange);
  if (!observer) {
    observer = new MutationObserver(onRecords);
    observer.observe(document, WATCHED);
    roots.clear();
    shadowDialogs.clear();
    adopt(openShadowRoots(document));
    document.addEventListener('focusin', onFocus, true);
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size || !observer) return;
    observer.disconnect();
    observer = null;
    document.removeEventListener('focusin', onFocus, true);
  };
}

/** The page's open modal dialogs: the document's, then those of its open shadow roots. */
export function pageModalDialogs(): Element[] {
  const shadow = observer
    ? [...shadowDialogs]
    : openShadowRoots(document).flatMap((root) => Array.from(root.querySelectorAll('dialog')));
  pageDialogs ??= document.getElementsByTagName('dialog');
  try {
    const light = pageDialogs.length ? Array.from(document.querySelectorAll('dialog:modal')) : [];
    return [...light, ...shadow.filter((dialog) => dialog.isConnected && dialog.matches(':modal'))];
  } catch {
    return [];
  }
}
