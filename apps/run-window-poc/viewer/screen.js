// One page's screen, in a run window tile or a page window: the page's frames on a canvas, and under Control the
// person's mouse and keys to the page, with the lists, menus, cursor and tooltips Chromium draws outside the page.
export const $ = (selector, root = document) => root.querySelector(selector);

export const escape = (text) =>
  String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const modifiers = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTONS = ['left', 'middle', 'right'];
/** The button DevTools names for the buttons held during a move (a `buttons` mask: 1 left, 2 right, 4 middle). */
const heldButton = (buttons) => (buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none');

/**
 * The screen in `root`, which holds a `.screen` with a canvas, a `.tip` and a `.note`. `send` takes the messages for
 * start.mjs; `screen.target` is the page it shows (its owner sets it), and `screen.onPaint(header)` runs after each frame.
 */
export function newScreen(root, lane, send) {
  const canvas = $('canvas', root);
  const screen = {
    lane,
    root,
    canvas,
    ctx: canvas.getContext('2d'),
    target: null,
    header: null,
    control: false,
    frames: [],
    pending: null,
    decoding: false,
    popup: null,
    mouse: null,
    tipTitle: '',
    tipTimer: null,
    noteTimer: null,
    onPaint: null,
    input: (event) => send({ type: 'input', lane: screen.lane, target: screen.target, event }),
  };
  wireInput(screen);
  return screen;
}

/** A frame as start.mjs sends it: a u32 header length, the JSON header, then the image. */
export function readFrame(buffer) {
  const length = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  const image = new Blob([new Uint8Array(buffer, 4 + length)], { type: header.type ?? 'image/jpeg' });
  return { header, image };
}

/** A frame for this screen: painted once decoded, the frames that came meanwhile skipped but the latest. */
export function takeFrame(screen, { header, image }, bytes) {
  screen.frames.push([performance.now(), bytes]);
  screen.pending = { header, image };
  if (!screen.decoding) void paint(screen);
}

/** The frames a second this screen got over the last two seconds, and their kilobytes a second. */
export function frameRate(screen) {
  const now = performance.now();
  screen.frames = screen.frames.filter(([at]) => now - at < 2000);
  const kilobytes = screen.frames.reduce((sum, [, bytes]) => sum + bytes, 0) / 2 / 1024;
  return { fps: screen.frames.length / 2, kilobytes };
}

async function paint(screen) {
  screen.decoding = true;
  while (screen.pending) {
    const { header, image } = screen.pending;
    screen.pending = null;
    try {
      const bitmap = await createImageBitmap(image);
      if (screen.canvas.width !== bitmap.width || screen.canvas.height !== bitmap.height) {
        screen.canvas.width = bitmap.width;
        screen.canvas.height = bitmap.height;
      }
      screen.ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      screen.header = header;
      screen.onPaint?.(header);
    } catch (error) {
      console.warn('A frame did not decode:', error.message);
    }
  }
  screen.decoding = false;
}

/** The messages for the page this screen shows: a list or menu to draw, its cursor and tooltip, a copy, its end. */
export function screenMessage(screen, message) {
  if (message.target !== screen.target) return;
  if (message.type === 'stream-end') return closePopup(screen);
  if (!screen.control) return;
  if (message.type === 'list-open') openList(screen, message);
  else if (message.type === 'menu-open') openMenu(screen, message);
  else if (message.type === 'pointer') {
    screen.canvas.style.cursor = message.cursor;
    setTip(screen, message.title);
  } else if (message.type === 'clipboard') copy(message.text);
}

const copy = (text) =>
  navigator.clipboard.writeText(text).catch((error) => console.warn('Could not copy:', error.message));

export function setControl(screen, on) {
  if (!on) {
    closePopup(screen);
    screen.canvas.style.cursor = '';
    setTip(screen, '');
  }
  screen.control = on;
  screen.root.classList.toggle('control', on);
  // The note says what Control does, then leaves the page's bottom free.
  const note = $('.note', screen.root);
  note.hidden = !on;
  clearTimeout(screen.noteTimer);
  if (on) screen.noteTimer = setTimeout(() => (note.hidden = true), 4000);
  if (on) screen.canvas.focus({ preventScroll: true });
}

/**
 * Where the page's image is in the canvas, in CSS pixels from its corner: a page of another shape than the canvas
 * shows whole, with bands beside it or above and below it.
 */
function imageBox(screen) {
  const { canvas } = screen;
  const scale = Math.min(canvas.clientWidth / canvas.width, canvas.clientHeight / canvas.height);
  const width = canvas.width * scale;
  const height = canvas.height * scale;
  return { x: (canvas.clientWidth - width) / 2, y: (canvas.clientHeight - height) / 2, width, height };
}

/** A point of the screen in CSS pixels of the page's viewport, kept inside it while a drag goes past its edge. */
function toPage(screen, event) {
  const rect = screen.canvas.getBoundingClientRect();
  const box = imageBox(screen);
  const clamp = (value, size) => Math.min(Math.max(Math.round(value), 0), size - 1);
  return {
    x: clamp(((event.clientX - rect.left - box.x) / box.width) * screen.header.w, screen.header.w),
    y: clamp(((event.clientY - rect.top - box.y) / box.height) * screen.header.h, screen.header.h),
  };
}

function wireInput(screen) {
  const { canvas, input } = screen;
  const active = () => screen.control && screen.header;
  // A press that closed the drawn list goes nowhere, nor does its release.
  let pressClosedList = false;
  const listKeys = new Set();
  let lastMove = 0;
  let moveTimer = null;
  // The screen keeps the mouse until its buttons are up, wherever it goes: a drag can select past the screen's edge.
  canvas.addEventListener('pointerdown', (e) => active() && canvas.setPointerCapture(e.pointerId));
  canvas.addEventListener('mousedown', (e) => {
    if (!active()) return;
    canvas.focus({ preventScroll: true });
    e.preventDefault();
    setTip(screen, '');
    if (screen.popup) {
      closePopup(screen);
      pressClosedList = true;
      return;
    }
    input({
      kind: 'mouse',
      action: 'down',
      button: BUTTONS[e.button] ?? 'left',
      buttons: e.buttons,
      clickCount: e.detail || 1,
      modifiers: modifiers(e),
      ...toPage(screen, e),
    });
  });
  canvas.addEventListener('mouseup', (e) => {
    if (!active()) return;
    if (pressClosedList) {
      pressClosedList = false;
      return;
    }
    input({
      kind: 'mouse',
      action: 'up',
      button: BUTTONS[e.button] ?? 'left',
      buttons: e.buttons,
      clickCount: e.detail || 1,
      modifiers: modifiers(e),
      ...toPage(screen, e),
    });
  });
  canvas.addEventListener('mouseleave', () => {
    screen.mouse = null;
    setTip(screen, '');
  });
  const sendMove = (move) => {
    clearTimeout(moveTimer);
    moveTimer = null;
    lastMove = performance.now();
    input({ kind: 'mouse', action: 'move', button: heldButton(move.buttons), ...move });
  };
  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    screen.mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (!active() || pressClosedList) return;
    const move = { buttons: e.buttons, modifiers: modifiers(e), ...toPage(screen, e) };
    // Every move of a drag; a hovering mouse's, every 30 ms at most, and always the one where it stops.
    const wait = 30 - (performance.now() - lastMove);
    if (e.buttons || wait <= 0) return sendMove(move);
    clearTimeout(moveTimer);
    moveTimer = setTimeout(() => sendMove(move), wait);
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!active()) return;
      e.preventDefault();
      if (screen.popup) return;
      // In pixels: some browsers count a wheel's turn in lines (deltaMode 1) or pages (2).
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? screen.header.h : 1;
      input({ kind: 'wheel', dx: e.deltaX * unit, dy: e.deltaY * unit, modifiers: modifiers(e), ...toPage(screen, e) });
    },
    { passive: false },
  );
  canvas.addEventListener('contextmenu', (e) => screen.control && e.preventDefault());
  for (const action of ['down', 'up']) {
    canvas.addEventListener(`key${action}`, (e) => {
      if (!screen.control) return;
      const shortcut = (e.ctrlKey || e.metaKey) && !e.altKey;
      // Paste reaches this window as a paste event, with the person's clipboard, typed into the page there.
      if (shortcut && e.code === 'KeyV') return;
      e.preventDefault();
      if (e.key === 'Escape' && e.shiftKey) {
        if (action === 'down') setControl(screen, false);
        return;
      }
      // The keys the drawn list takes, down and up; any other key's release still reaches the page.
      if (action === 'down' && screen.popup) {
        listKeys.add(e.code);
        return popupKey(screen, e);
      }
      if (action === 'up' && listKeys.delete(e.code)) return;
      // Copy and cut also bring the page's selected text to the person's clipboard.
      if (action === 'down' && shortcut && (e.code === 'KeyC' || e.code === 'KeyX')) input({ kind: 'copy' });
      input({ kind: 'key', action, key: e.key, code: e.code, modifiers: modifiers(e) });
    });
  }
  canvas.addEventListener('paste', (e) => {
    if (!screen.control) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain');
    if (text) input({ kind: 'paste', text });
  });
}

/**
 * Draws a popup over the screen, where Chromium would draw one outside the page and no frame shows it: a `<select>`'s
 * list, or a context menu. It opens from `anchor`, a box in page pixels (under it, or over it where there is more
 * room); picking one of its `items` calls `choose` with its index.
 */
function openPopup(screen, { role, anchor, fontSize = 13, items, active = -1, choose }) {
  closePopup(screen);
  const box = imageBox(screen);
  const scale = box.width / screen.header.w;
  const el = document.createElement('div');
  el.className = `popup ${role}`;
  el.setAttribute('role', role);
  el.style.fontSize = `${Math.max(11, fontSize * scale)}px`;
  const itemRole = role === 'menu' ? 'menuitem' : 'option';
  let group = '';
  el.innerHTML = items
    .map((item, index) => {
      if (item.hidden) return '';
      if (item.separator) return '<hr />';
      const heading = item.group && item.group !== group ? `<div class="group">${escape(item.group)}</div>` : '';
      group = item.group ?? '';
      const state = item.disabled ? ' aria-disabled="true"' : '';
      return `${heading}<div role="${itemRole}" data-index="${index}"${state}>${escape(item.label) || '&nbsp;'}</div>`;
    })
    .join('');
  screen.root.querySelector('.screen').append(el);
  const below = box.height - (anchor.y + anchor.height) * scale;
  const above = anchor.y * scale;
  el.style.minWidth = `${anchor.width * scale}px`;
  el.style.maxHeight = `${Math.max(80, Math.max(below, above) - 4)}px`;
  el.style.left = `${box.x + Math.max(0, Math.min(anchor.x * scale, box.width - el.offsetWidth))}px`;
  el.style.top = below >= el.offsetHeight || below >= above ? `${box.y + (anchor.y + anchor.height) * scale}px` : '';
  el.style.bottom = el.style.top ? '' : `${screen.canvas.clientHeight - box.y - anchor.y * scale}px`;
  screen.popup = { el, role, items, active, choose, typed: '', typedAt: 0 };
  setActive(screen, active);
  // The canvas keeps the focus: the popup's keys arrive there.
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('mousemove', (e) => {
    const row = e.target.closest('[data-index]');
    if (row && !row.ariaDisabled) setActive(screen, Number(row.dataset.index));
  });
  el.addEventListener('click', (e) => {
    const row = e.target.closest('[data-index]');
    if (row && !row.ariaDisabled) pick(screen, Number(row.dataset.index));
  });
}

export function closePopup(screen) {
  screen.popup?.el.remove();
  screen.popup = null;
}

function setActive(screen, index) {
  const { popup } = screen;
  popup.active = index;
  for (const row of popup.el.querySelectorAll('.on')) {
    row.classList.remove('on');
    row.removeAttribute('aria-selected');
  }
  const row = popup.el.querySelector(`[data-index="${index}"]`);
  row?.classList.add('on');
  if (popup.role === 'listbox') row?.setAttribute('aria-selected', 'true');
  row?.scrollIntoView({ block: 'nearest' });
}

function pick(screen, index) {
  const { choose } = screen.popup;
  closePopup(screen);
  choose(index);
}

/** A popup's keys, as a native list or menu takes them: arrows, Home, End, pages, Enter or Space, Escape, letters. */
function popupKey(screen, e) {
  const { popup } = screen;
  const usable = popup.items.flatMap((item, index) => (item.disabled || item.hidden || item.separator ? [] : [index]));
  const at = Math.max(0, usable.indexOf(popup.active));
  const go = (position) =>
    usable.length && setActive(screen, usable[Math.min(Math.max(position, 0), usable.length - 1)]);
  if (e.key === 'ArrowDown') go(usable.includes(popup.active) ? at + 1 : 0);
  else if (e.key === 'ArrowUp') go(usable.includes(popup.active) ? at - 1 : usable.length - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(usable.length - 1);
  else if (e.key === 'PageDown') go(at + 10);
  else if (e.key === 'PageUp') go(at - 10);
  else if (e.key === 'Enter' || e.key === ' ') {
    if (usable.includes(popup.active)) pick(screen, popup.active);
    else closePopup(screen);
  } else if (e.key === 'Escape' || e.key === 'Tab') closePopup(screen);
  else if ([...e.key].length === 1) {
    // Letters typed within a second find the next item that starts with them.
    popup.typed = (e.timeStamp - popup.typedAt < 1000 ? popup.typed : '') + e.key.toLowerCase();
    popup.typedAt = e.timeStamp;
    const order = [...usable.slice(at + (popup.typed.length === 1 ? 1 : 0)), ...usable];
    const found = order.find((index) => popup.items[index].label.toLowerCase().startsWith(popup.typed));
    if (found !== undefined) setActive(screen, found);
  }
}

/** A `<select>`'s list: choosing an option sets it on the page. */
function openList(screen, { box, fontSize, selected, options }) {
  openPopup(screen, {
    role: 'listbox',
    anchor: box,
    fontSize,
    items: options,
    active: selected,
    choose: (index) => screen.input({ kind: 'pick', index }),
  });
}

/** The browser's context menu, for a right-click the page did not take for a menu of its own. */
function openMenu(screen, { x, y, link, selection, editable, back, forward }) {
  const { input } = screen;
  const items = [
    { label: 'Back', disabled: !back, run: () => input({ kind: 'menu', action: 'back' }) },
    { label: 'Forward', disabled: !forward, run: () => input({ kind: 'menu', action: 'forward' }) },
    { label: 'Reload', run: () => input({ kind: 'menu', action: 'reload' }) },
    { separator: true },
    { label: 'Copy', disabled: !selection, run: () => input({ kind: 'copy' }) },
    {
      label: 'Paste',
      disabled: !editable,
      run: () =>
        navigator.clipboard
          .readText()
          .then((text) => text && input({ kind: 'paste', text }))
          .catch((error) => console.warn('Could not paste:', error.message)),
    },
    { label: 'Select all', run: () => input({ kind: 'menu', action: 'selectAll' }) },
    ...(link ? [{ separator: true }, { label: 'Copy link address', run: () => copy(link) }] : []),
  ];
  openPopup(screen, {
    role: 'menu',
    anchor: { x, y, width: 0, height: 0 },
    items,
    choose: (index) => items[index].run(),
  });
}

/** A page's tooltip (its `title`), shown near the mouse as the browser shows it, after a moment still. */
function setTip(screen, title) {
  if (title && title === screen.tipTitle) return;
  screen.tipTitle = title;
  clearTimeout(screen.tipTimer);
  const tip = screen.root.querySelector('.tip');
  tip.hidden = true;
  if (!title || !screen.mouse) return;
  screen.tipTimer = setTimeout(() => {
    tip.textContent = title;
    tip.hidden = false;
    const width = screen.canvas.clientWidth;
    tip.style.left = `${Math.max(0, Math.min(screen.mouse.x + 4, width - tip.offsetWidth))}px`;
    tip.style.top = `${screen.mouse.y + 20}px`;
  }, 600);
}
