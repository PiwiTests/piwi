/**
 * The page's modal dialogs, those in its open shadow roots (a web component's) with those of the document. While a
 * surface follows them, a watch keeps the open shadow roots and the dialogs they hold: each root found as the watch
 * starts, in a subtree the page adds, on the way of a focus, or by a scan every `SWEEP_MS` while the page shows (a
 * shadow root attached to an element already in the page, a custom element defined late, makes no change the watch
 * sees). A root whose host leaves the page, and a dialog that leaves it, are let go. A closed shadow root stays out of
 * reach.
 */

const WATCHED: MutationObserverInit = { subtree: true, childList: true, attributes: true, attributeFilter: ['open'] };
const SWEEP_MS = 1000;

let observer: MutationObserver | null = null;
let sweep: ReturnType<typeof setInterval> | null = null;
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

/** Lets go of the roots whose host left the page, and of the dialogs that left it. */
function prune(): void {
  for (const root of roots) if (!root.host.isConnected) roots.delete(root);
  for (const dialog of shadowDialogs) if (!dialog.isConnected) shadowDialogs.delete(dialog);
}

/** Watches the open shadow roots not watched yet, those attached to an element already in the page, while it shows. */
function sweepRoots(): void {
  if (!document.hidden && adopt(openShadowRoots(document))) notify();
}

function onRecords(records: MutationRecord[]): void {
  for (const record of records) {
    for (const node of Array.from(record.addedNodes)) {
      if (!isElement(node)) continue;
      adopt(openShadowRoots(node));
      if (!isShadowRoot(node.getRootNode())) continue;
      if (node.localName === 'dialog') shadowDialogs.add(node);
      for (const dialog of Array.from(node.querySelectorAll('dialog'))) shadowDialogs.add(dialog);
    }
  }
  if (records.some((record) => record.removedNodes.length)) prune();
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
    sweep = setInterval(sweepRoots, SWEEP_MS);
  }
  return () => {
    listeners.delete(onChange);
    if (listeners.size || !observer) return;
    observer.disconnect();
    observer = null;
    if (sweep) clearInterval(sweep);
    sweep = null;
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
