// What the run window runs in a test's page, the same through DevTools (lanes.mjs) and through Playwright
// (worker-pages.mjs), and the input rules both share. Each function after `point` stands alone, as its source runs in
// the page: it takes one argument at most, after the element it is called on.

/** Whether a key opens a focused `<select>`'s list: Space, Alt+Up or Alt+Down, F4. */
export function opensList(event) {
  const modifiers = event.modifiers ?? 0;
  if (event.key === ' ') return modifiers === 0;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') return modifiers === 1;
  return event.key === 'F4';
}

/** An input event's point, as the source of the argument `selectAt` and `pointerAt` take. */
export function point(event) {
  return JSON.stringify({ x: Number(event.x), y: Number(event.y) });
}

/** The viewport's size in the pixels input takes: the layout viewport as the visual viewport scales it. */
export function viewSize() {
  const scale = visualViewport?.scale ?? 1;
  return { w: Math.round(innerWidth * scale), h: Math.round(innerHeight * scale) };
}

/** The `<select>` at a point that shows a list when pressed (through open shadow roots), else null. */
export function selectAt({ x, y }) {
  let element = document.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  const opens = element instanceof HTMLSelectElement && !element.multiple && element.size <= 1 && !element.disabled;
  return opens ? element : null;
}

/** The focused `<select>` that shows a list (through open shadow roots), else null. */
export function focusedSelect() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const opens = element instanceof HTMLSelectElement && !element.multiple && element.size <= 1 && !element.disabled;
  return opens ? element : null;
}

/** A `<select>`'s box, font size and options, for the run window to draw its list; focuses it, as a press does. */
export function describeList(select) {
  select.focus();
  const box = select.getBoundingClientRect();
  return {
    box: { x: box.x, y: box.y, width: box.width, height: box.height },
    fontSize: parseFloat(getComputedStyle(select).fontSize) || 13,
    selected: select.selectedIndex,
    options: [...select.options].map((option) => {
      const group = option.parentElement instanceof HTMLOptGroupElement ? option.parentElement : null;
      return {
        label: option.label,
        group: group?.label ?? '',
        disabled: option.disabled || !!group?.disabled,
        hidden: option.hidden,
      };
    }),
  };
}

/** Chooses a `<select>`'s option the person picked, with the events a choice fires. */
export function chooseOption(select, index) {
  if (select.selectedIndex === index) return;
  select.selectedIndex = index;
  select.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
  select.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * The cursor and the tooltip the page shows at a point: the CSS `cursor` (for `auto`, a text cursor over text or a
 * text field) and the `title` of the element or its closest ancestor that has one, through open shadow roots.
 */
export function pointerAt({ x, y }) {
  let element = document.elementFromPoint(x, y);
  while (element?.shadowRoot) {
    const inner = element.shadowRoot.elementFromPoint(x, y);
    if (!inner || inner === element) break;
    element = inner;
  }
  if (!element) return { cursor: 'default', title: '' };
  let titled = element;
  while (titled && !titled.title) titled = titled.parentElement ?? titled.getRootNode().host;
  const title = titled?.title ?? '';
  const style = getComputedStyle(element);
  if (style.cursor !== 'auto') return { cursor: style.cursor, title };
  if (element.isContentEditable || element instanceof HTMLTextAreaElement) return { cursor: 'text', title };
  if (element instanceof HTMLInputElement) {
    const typed = ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(element.type);
    return { cursor: typed ? 'text' : 'default', title };
  }
  if (style.userSelect === 'none') return { cursor: 'default', title };
  // Over the glyphs of a text node, not only near one: the caret's position finds the closest text even off it.
  const node = document.caretPositionFromPoint
    ? document.caretPositionFromPoint(x, y)?.offsetNode
    : document.caretRangeFromPoint(x, y)?.startContainer;
  if (node?.nodeType !== Node.TEXT_NODE || !node.textContent.trim()) return { cursor: 'default', title };
  const text = document.createRange();
  text.selectNodeContents(node);
  const over = [...text.getClientRects()].some((r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  return { cursor: over ? 'text' : 'default', title };
}

/**
 * The page's next `contextmenu` event, once its own listeners have run: whether one prevented it (a menu of the page's
 * own), and what the browser's menu offers there. Null if none comes within 10 seconds.
 */
export function nextContextMenu() {
  return new Promise((resolve) => {
    const done = (value) => {
      removeEventListener('contextmenu', listen, true);
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => done(null), 10_000);
    function listen(event) {
      const target = event.composedPath()[0];
      const field = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement ? target : null;
      const fieldSelection = typeof field?.selectionStart === 'number' && field.selectionStart !== field.selectionEnd;
      setTimeout(() =>
        done({
          prevented: event.defaultPrevented,
          x: event.clientX,
          y: event.clientY,
          link: target.closest?.('a[href]')?.href ?? '',
          selection: fieldSelection || (getSelection()?.toString() ?? '') !== '',
          editable: !!target.isContentEditable || (!!field && !field.readOnly && !field.disabled),
        }),
      );
    }
    addEventListener('contextmenu', listen, true);
  });
}

/** The page's selected text: in the focused field if it has a selection (never a password), else the document's. */
export function selectedText() {
  let element = document.activeElement;
  while (element?.shadowRoot?.activeElement) element = element.shadowRoot.activeElement;
  const start = element?.selectionStart;
  if (typeof start === 'number' && start !== element.selectionEnd) {
    return element.type === 'password' ? '' : element.value.slice(start, element.selectionEnd);
  }
  return getSelection()?.toString() ?? '';
}
