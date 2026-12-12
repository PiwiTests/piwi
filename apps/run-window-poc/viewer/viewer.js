// The run window's page: the suite's tests, a tile per worker showing its page live, and the run's timeline.
const $ = (selector, root = document) => root.querySelector(selector);
const ICON = {
  idle: '·',
  queued: '○',
  running: '◐',
  passed: '✓',
  flaky: '✓',
  failed: '✗',
  timedOut: '✗',
  interrupted: '✗',
  skipped: '–',
};
const FAILED = new Set(['failed', 'timedOut', 'interrupted']);
/** The size of a popped-out worker window, in screen pixels: a 1280 × 720 page and Chromium's own bars. */
const POPPED = { width: 1300, height: 860 };

let settings = { headed: false, workers: 0, fps: 0, quality: 0, still: true, scrollbars: true };
const tests = new Map();
const lanes = new Map();
let attempts = [];
let run = null;
/** The worker shown big, the others as thumbnails beside it; null shows every worker the same size. */
let focused = null;
/** How the server's system measures memory, for the usage tooltips. */
let memoryMeasure = '';

const socket = new WebSocket(`ws://${location.host}/?role=viewer`);
socket.binaryType = 'arraybuffer';
socket.addEventListener('message', (event) =>
  typeof event.data === 'string' ? onMessage(JSON.parse(event.data)) : onFrame(event.data),
);
socket.addEventListener('close', () => ($('#summary').textContent = 'Disconnected: start.mjs has stopped.'));
const send = (message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));

$('#run-all').addEventListener('click', () => send({ type: 'run' }));
$('#stop').addEventListener('click', () => send({ type: 'stop' }));

function onMessage(message) {
  switch (message.type) {
    case 'hello':
      memoryMeasure = message.memoryMeasure;
      $('#suite').textContent = message.suite;
      $('#suite').title = `Runs ${message.suite}`;
      setSettings(message.settings);
      setTests(message.tests, message.listError);
      if (message.run) {
        startRun(message.run);
        message.run.events.forEach(onMessage);
      }
      break;
    case 'list':
      setTests(message.tests, message.listError);
      break;
    case 'settings':
      setSettings(message.settings);
      break;
    case 'run-start':
      startRun(message.run);
      break;
    case 'run-end':
      endRun(message.at);
      break;
    case 'begin-run':
      for (const id of message.ids) {
        const test = tests.get(id);
        if (test) Object.assign(test, { status: 'queued', error: null, duration: null, retry: 0, lane: null });
      }
      renderList();
      break;
    case 'begin':
      onBegin(message);
      break;
    case 'step': {
      const tile = lanes.get(message.lane);
      if (tile?.test === message.id) $('.step', tile.el).textContent = message.title;
      break;
    }
    case 'end':
      onEnd(message);
      break;
    case 'list-open': {
      const tile = lanes.get(message.lane);
      if (tile?.control && tile.test === message.test) openList(tile, message);
      break;
    }
    case 'pointer': {
      const tile = lanes.get(message.lane);
      if (!tile?.control) break;
      tile.canvas.style.cursor = message.cursor;
      setTip(tile, message.title);
      break;
    }
    case 'menu-open': {
      const tile = lanes.get(message.lane);
      if (tile?.control && tile.test === message.test) openMenu(tile, message);
      break;
    }
    case 'clipboard':
      navigator.clipboard.writeText(message.text).catch((error) => console.warn('Could not copy:', error.message));
      break;
    case 'usage': {
      const tile = lanes.get(message.lane);
      if (!tile) break;
      tile.usage = message.usage;
      showUsage(tile);
      break;
    }
    case 'stream-end':
      if (lanes.get(message.lane)) closePopup(lanes.get(message.lane));
      break;
    case 'worker-error':
      console.warn(`Worker ${message.lane + 1}: ${message.message}`);
      break;
  }
  renderSummary();
}

function setSettings(next) {
  settings = next;
  $('#mode').textContent =
    `${settings.headed ? 'headed' : 'headless'} · ${settings.workers} workers · ${settings.fps} fps · quality ${settings.quality}`;
}

const dialog = $('#settings');
const form = $('form', dialog);
const showValues = () => {
  for (const range of form.querySelectorAll('input[type=range]')) range.nextElementSibling.value = range.value;
};
function openSettings() {
  form.workers.value = settings.workers;
  form.headed.checked = settings.headed;
  form.fps.value = settings.fps;
  form.quality.value = settings.quality;
  form.still.checked = settings.still;
  form.scrollbars.checked = settings.scrollbars;
  showValues();
  $('#next-run').hidden = !run || !!run.endedAt;
  dialog.returnValue = '';
  dialog.showModal();
}
$('#open-settings').addEventListener('click', openSettings);
$('#mode').addEventListener('click', openSettings);
form.addEventListener('input', showValues);
dialog.addEventListener('close', () => {
  if (dialog.returnValue !== 'apply') return;
  send({
    type: 'settings',
    settings: {
      workers: Number(form.workers.value),
      headed: form.headed.checked,
      fps: Number(form.fps.value),
      quality: Number(form.quality.value),
      still: form.still.checked,
      scrollbars: form.scrollbars.checked,
    },
  });
});

function setTests(list, listError) {
  const known = new Map(tests);
  tests.clear();
  for (const test of list) tests.set(test.id, { status: 'idle', ...known.get(test.id), ...test });
  renderList(listError);
}

function startRun(shown) {
  run = { startedAt: shown.startedAt, endedAt: null, settings: shown.settings };
  attempts = [];
  for (const tile of lanes.values()) tile.el.remove();
  lanes.clear();
  layout();
  renderUsage();
  $('#grid').innerHTML = '<p class="muted empty">Starting the workers…</p>';
  $('#run-all').disabled = true;
  $('#stop').disabled = false;
  renderList();
}

function endRun(at) {
  if (run) run.endedAt = at;
  for (const test of tests.values()) {
    if (test.status === 'queued') test.status = 'idle';
    if (test.status === 'running') test.status = 'interrupted';
  }
  for (const attempt of attempts) if (!attempt.end) Object.assign(attempt, { end: at, status: 'interrupted' });
  for (const tile of lanes.values()) {
    setIdle(tile);
    setControl(tile, false);
    tile.usage = null;
    showUsage(tile);
  }
  $('#run-all').disabled = false;
  $('#stop').disabled = true;
  renderList();
  renderTimeline();
}

function onBegin({ id, lane, retry, at }) {
  const test = tests.get(id);
  if (test) Object.assign(test, { status: 'running', retry, lane });
  attempts.push({ id, lane, retry, begin: at, end: null, status: 'running' });
  const tile = tileOf(lane);
  tile.test = id;
  tile.el.classList.remove('idle');
  $('.test', tile.el).textContent = test?.title ?? '';
  $('.retry', tile.el).textContent = retry ? `retry ${retry}` : '';
  $('.step', tile.el).textContent = ' ';
  renderList();
}

function onEnd({ id, lane, retry, status, error, duration, at }) {
  const shown = status === 'passed' && retry > 0 ? 'flaky' : status;
  const attempt = attempts.findLast((a) => a.id === id && a.retry === retry);
  if (attempt) Object.assign(attempt, { end: at, status: shown });
  const test = tests.get(id);
  if (test) Object.assign(test, { status: shown, error, duration });
  const tile = lanes.get(lane);
  if (tile?.test === id) setIdle(tile);
  renderList();
}

function setIdle(tile) {
  closePopup(tile);
  tile.el.classList.add('idle');
  $('.step', tile.el).textContent = run?.endedAt ? 'Run ended' : 'Waiting for the next test';
}

const escape = (text) =>
  String(text).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

function renderList(listError) {
  const files = Map.groupBy(tests.values(), (test) => test.file);
  const running = !!run && !run.endedAt;
  const rows = [...files].map(
    ([file, list]) =>
      `<h3>${escape(file)}</h3>` +
      list
        .map((test) => {
          const meta =
            test.status === 'running'
              ? `worker ${test.lane + 1}${test.retry ? ` · retry ${test.retry}` : ''}`
              : test.duration != null
                ? `${(test.duration / 1000).toFixed(1)} s`
                : '';
          const error = FAILED.has(test.status) && test.error ? `<div class="error">${escape(test.error)}</div>` : '';
          return `<div class="t ${test.status}" data-id="${escape(test.id)}"><div class="line"><span class="s">${ICON[test.status] ?? '?'}</span><span class="title" title="${escape(test.title)}">${escape(test.title)}</span><span class="meta">${meta}</span>${running ? '' : '<button class="go" title="Run this test">▶</button>'}</div>${error}</div>`;
        })
        .join(''),
  );
  const problem = listError ? `<p class="error">${escape(listError)}</p>` : '';
  $('#list').innerHTML = problem + (rows.join('') || '<p class="muted">No tests found.</p>');
}

$('#list').addEventListener('click', (event) => {
  const row = event.target.closest('.t');
  if (!row) return;
  const test = tests.get(row.dataset.id);
  if (event.target.closest('.go')) send({ type: 'run', ids: [row.dataset.id] });
  else if (test?.status === 'running' && focused !== null && lanes.has(test.lane)) setFocus(test.lane);
  else if (test?.status === 'running') {
    const tile = lanes.get(test.lane);
    tile?.el.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    tile?.el.classList.add('flash');
    setTimeout(() => tile?.el.classList.remove('flash'), 800);
  }
});

function renderSummary() {
  const count = (status) => [...tests.values()].filter((test) => test.status === status).length;
  const parts = [
    ['running', count('running')],
    ['queued', count('queued')],
    ['passed', count('passed')],
    ['flaky', count('flaky')],
    ['failed', count('failed') + count('timedOut') + count('interrupted')],
  ].filter(([, n]) => n);
  $('#summary').textContent = parts.map(([name, n]) => `${n} ${name}`).join(' · ');
}

function tileOf(lane) {
  if (lanes.has(lane)) return lanes.get(lane);
  $('#grid .empty')?.remove();
  const el = document.createElement('div');
  el.className = 'tile idle';
  el.dataset.lane = lane;
  el.innerHTML = `<div class="bar"><span class="name">Worker ${lane + 1}</span><span class="test"></span><span class="retry"></span>
    <button class="ctl" title="Send your mouse and keys to this page (Shift+Esc to stop)">Control</button>
    <button class="pop"></button><button class="big"></button></div>
    <div class="step"> </div>
    <div class="screen"><canvas tabindex="0"></canvas><span class="tip" hidden></span><span class="note" hidden>Your input reaches the page while the test runs · Shift+Esc to stop</span></div>
    <div class="foot"><span class="stream">Waiting for frames…</span><span class="use"></span></div>`;
  const after = [...lanes.values()].filter((t) => t.lane < lane).sort((a, b) => b.lane - a.lane)[0];
  if (after) after.el.after(el);
  else $('#grid').prepend(el);
  const canvas = $('canvas', el);
  const tile = {
    lane,
    el,
    canvas,
    ctx: canvas.getContext('2d'),
    header: null,
    test: null,
    control: false,
    popped: false,
    frames: [],
    pending: null,
    decoding: false,
    popup: null,
    mouse: null,
    tipTitle: '',
    tipTimer: null,
  };
  const pop = $('.pop', el);
  pop.textContent = 'Pop out';
  const headed = (run?.settings ?? settings).headed;
  pop.disabled = !headed;
  pop.title = headed
    ? "Bring this worker's real window next to this one"
    : 'Turn on Headed browsers in Settings and run again to pop a worker out';
  pop.addEventListener('click', () => {
    tile.popped = !tile.popped;
    pop.textContent = tile.popped ? 'Send back' : 'Pop out';
    send({ type: 'popout', lane, back: !tile.popped, bounds: tile.popped ? popBounds(lane) : undefined });
  });
  $('.ctl', el).addEventListener('click', () => setControl(tile, !tile.control));
  $('.big', el).addEventListener('click', () => setFocus(focused === lane ? null : lane));
  // A thumbnail takes no input: a click on it shows that worker big.
  el.addEventListener('click', (event) => {
    if (el.classList.contains('thumb') && !event.target.closest('button')) setFocus(lane);
  });
  wireInput(tile);
  lanes.set(lane, tile);
  layout();
  return tile;
}

function setFocus(lane) {
  focused = lane;
  layout();
}

/**
 * Every worker the same size in a grid, or, while one is focused, that one big and the others as thumbnails in a
 * column beside it. The tiles stay where they are in the page: the grid places them, so no frame is lost.
 */
function layout() {
  const big = focused !== null && lanes.has(focused);
  const grid = $('#grid');
  grid.classList.toggle('focused', big);
  grid.style.setProperty('--thumbs', String(Math.max(1, lanes.size - 1)));
  for (const tile of lanes.values()) {
    const isBig = big && tile.lane === focused;
    const isThumb = big && !isBig;
    tile.el.classList.toggle('big', isBig);
    tile.el.classList.toggle('thumb', isThumb);
    if (isThumb && tile.control) setControl(tile, false);
    const button = $('.big', tile.el);
    button.textContent = isBig ? '⤡' : '⤢';
    button.title = isBig ? 'Show every worker the same size' : 'Show this worker big, the others beside it';
  }
}

function setControl(tile, on) {
  if (!on) closePopup(tile);
  if (!on) tile.canvas.style.cursor = '';
  if (!on) setTip(tile, '');
  tile.control = on;
  tile.el.classList.toggle('control', on);
  // The note says what Control does, then leaves the page's bottom free.
  const note = $('.note', tile.el);
  note.hidden = !on;
  clearTimeout(tile.noteTimer);
  if (on) tile.noteTimer = setTimeout(() => (note.hidden = true), 4000);
  if (on) tile.canvas.focus({ preventScroll: true });
}

/** Beside this window if the screen has room on its right, else on its left, else over it; a lane's own offset. */
function popBounds(lane) {
  const screenLeft = screen.availLeft ?? 0;
  const right = window.screenX + window.outerWidth;
  let left = window.screenX + 60;
  if (right + POPPED.width <= screenLeft + screen.availWidth) left = right;
  else if (window.screenX - POPPED.width >= screenLeft) left = window.screenX - POPPED.width;
  const top = Math.max(window.screenY, screen.availTop ?? 0);
  return { left: Math.round(left + lane * 30), top: Math.round(top + lane * 30), ...POPPED };
}

const modifiers = (e) => (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);
const BUTTONS = ['left', 'middle', 'right'];
/** The button DevTools names for the buttons held during a move (a `buttons` mask: 1 left, 2 right, 4 middle). */
const heldButton = (buttons) => (buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none');

/** A point of the tile in CSS pixels of the page's viewport, kept inside it while a drag goes past the tile's edge. */
function toPage(tile, event) {
  const rect = tile.canvas.getBoundingClientRect();
  const clamp = (value, size) => Math.min(Math.max(Math.round(value), 0), size - 1);
  return {
    x: clamp(((event.clientX - rect.left) / rect.width) * tile.header.w, tile.header.w),
    y: clamp(((event.clientY - rect.top) / rect.height) * tile.header.h, tile.header.h),
  };
}

function wireInput(tile) {
  const { canvas, lane } = tile;
  const input = (event) => send({ type: 'input', lane, event });
  const active = () => tile.control && tile.header;
  // A press that closed the drawn list goes nowhere, nor does its release.
  let pressClosedList = false;
  const listKeys = new Set();
  let lastMove = 0;
  let moveTimer = null;
  // The tile keeps the mouse until its buttons are up, wherever it goes: a drag can select past the tile's edge.
  canvas.addEventListener('pointerdown', (e) => active() && canvas.setPointerCapture(e.pointerId));
  canvas.addEventListener('mousedown', (e) => {
    if (!active()) return;
    canvas.focus({ preventScroll: true });
    e.preventDefault();
    setTip(tile, '');
    if (tile.popup) {
      closePopup(tile);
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
      ...toPage(tile, e),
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
      ...toPage(tile, e),
    });
  });
  canvas.addEventListener('mouseleave', () => {
    tile.mouse = null;
    setTip(tile, '');
  });
  const sendMove = (move) => {
    clearTimeout(moveTimer);
    moveTimer = null;
    lastMove = performance.now();
    input({ kind: 'mouse', action: 'move', button: heldButton(move.buttons), ...move });
  };
  canvas.addEventListener('mousemove', (e) => {
    const rect = canvas.getBoundingClientRect();
    tile.mouse = { x: e.clientX - rect.left, y: e.clientY - rect.top };
    if (!active() || pressClosedList) return;
    const move = { buttons: e.buttons, modifiers: modifiers(e), ...toPage(tile, e) };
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
      if (tile.popup) return;
      // In pixels: some browsers count a wheel's turn in lines (deltaMode 1) or pages (2).
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? tile.header.h : 1;
      input({ kind: 'wheel', dx: e.deltaX * unit, dy: e.deltaY * unit, modifiers: modifiers(e), ...toPage(tile, e) });
    },
    { passive: false },
  );
  canvas.addEventListener('contextmenu', (e) => tile.control && e.preventDefault());
  for (const action of ['down', 'up']) {
    canvas.addEventListener(`key${action}`, (e) => {
      if (!tile.control) return;
      const shortcut = (e.ctrlKey || e.metaKey) && !e.altKey;
      // Paste reaches this window as a paste event, with the person's clipboard, typed into the page there.
      if (shortcut && e.code === 'KeyV') return;
      e.preventDefault();
      if (e.key === 'Escape' && e.shiftKey) {
        if (action === 'down') setControl(tile, false);
        return;
      }
      // The keys the drawn list takes, down and up; any other key's release still reaches the page.
      if (action === 'down' && tile.popup) {
        listKeys.add(e.code);
        return popupKey(tile, e);
      }
      if (action === 'up' && listKeys.delete(e.code)) return;
      // Copy and cut also bring the page's selected text to the person's clipboard.
      if (action === 'down' && shortcut && (e.code === 'KeyC' || e.code === 'KeyX')) input({ kind: 'copy' });
      input({ kind: 'key', action, key: e.key, code: e.code, modifiers: modifiers(e) });
    });
  }
  canvas.addEventListener('paste', (e) => {
    if (!tile.control) return;
    e.preventDefault();
    const text = e.clipboardData?.getData('text/plain');
    if (text) input({ kind: 'paste', text });
  });
}

/**
 * Draws a popup over the tile, where Chromium would draw one outside the page and no frame shows it: a `<select>`'s
 * list, or a context menu. It opens from `anchor`, a box in page pixels (under it, or over it where there is more
 * room); picking one of its `items` calls `choose` with its index.
 */
function openPopup(tile, { role, anchor, fontSize = 13, items, active = -1, choose }) {
  closePopup(tile);
  const scale = tile.canvas.clientWidth / tile.header.w;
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
  tile.el.querySelector('.screen').append(el);
  const width = tile.canvas.clientWidth;
  const height = tile.canvas.clientHeight;
  const below = height - (anchor.y + anchor.height) * scale;
  const above = anchor.y * scale;
  el.style.minWidth = `${anchor.width * scale}px`;
  el.style.maxHeight = `${Math.max(80, Math.max(below, above) - 4)}px`;
  el.style.left = `${Math.max(0, Math.min(anchor.x * scale, width - el.offsetWidth))}px`;
  el.style.top = below >= el.offsetHeight || below >= above ? `${(anchor.y + anchor.height) * scale}px` : '';
  el.style.bottom = el.style.top ? '' : `${height - anchor.y * scale}px`;
  tile.popup = { el, role, items, active, choose, typed: '', typedAt: 0 };
  setActive(tile, active);
  // The canvas keeps the focus: the popup's keys arrive there.
  el.addEventListener('mousedown', (e) => e.preventDefault());
  el.addEventListener('mousemove', (e) => {
    const row = e.target.closest('[data-index]');
    if (row && !row.ariaDisabled) setActive(tile, Number(row.dataset.index));
  });
  el.addEventListener('click', (e) => {
    const row = e.target.closest('[data-index]');
    if (row && !row.ariaDisabled) pick(tile, Number(row.dataset.index));
  });
}

function closePopup(tile) {
  tile.popup?.el.remove();
  tile.popup = null;
}

function setActive(tile, index) {
  const { popup } = tile;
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

function pick(tile, index) {
  const { choose } = tile.popup;
  closePopup(tile);
  choose(index);
}

/** A popup's keys, as a native list or menu takes them: arrows, Home, End, pages, Enter or Space, Escape, letters. */
function popupKey(tile, e) {
  const { popup } = tile;
  const usable = popup.items.flatMap((item, index) => (item.disabled || item.hidden || item.separator ? [] : [index]));
  const at = Math.max(0, usable.indexOf(popup.active));
  const go = (position) => usable.length && setActive(tile, usable[Math.min(Math.max(position, 0), usable.length - 1)]);
  if (e.key === 'ArrowDown') go(usable.includes(popup.active) ? at + 1 : 0);
  else if (e.key === 'ArrowUp') go(usable.includes(popup.active) ? at - 1 : usable.length - 1);
  else if (e.key === 'Home') go(0);
  else if (e.key === 'End') go(usable.length - 1);
  else if (e.key === 'PageDown') go(at + 10);
  else if (e.key === 'PageUp') go(at - 10);
  else if (e.key === 'Enter' || e.key === ' ') {
    if (usable.includes(popup.active)) pick(tile, popup.active);
    else closePopup(tile);
  } else if (e.key === 'Escape' || e.key === 'Tab') closePopup(tile);
  else if ([...e.key].length === 1) {
    // Letters typed within a second find the next item that starts with them.
    popup.typed = (e.timeStamp - popup.typedAt < 1000 ? popup.typed : '') + e.key.toLowerCase();
    popup.typedAt = e.timeStamp;
    const order = [...usable.slice(at + (popup.typed.length === 1 ? 1 : 0)), ...usable];
    const found = order.find((index) => popup.items[index].label.toLowerCase().startsWith(popup.typed));
    if (found !== undefined) setActive(tile, found);
  }
}

/** A `<select>`'s list: choosing an option sets it on the page. */
function openList(tile, { box, fontSize, selected, options }) {
  openPopup(tile, {
    role: 'listbox',
    anchor: box,
    fontSize,
    items: options,
    active: selected,
    choose: (index) => send({ type: 'input', lane: tile.lane, event: { kind: 'pick', index } }),
  });
}

/** The browser's context menu, for a right-click the page did not take for a menu of its own. */
function openMenu(tile, { x, y, link, selection, editable, back, forward }) {
  const input = (event) => send({ type: 'input', lane: tile.lane, event });
  const copyText = (text) =>
    navigator.clipboard.writeText(text).catch((error) => console.warn('Could not copy:', error.message));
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
    ...(link ? [{ separator: true }, { label: 'Copy link address', run: () => copyText(link) }] : []),
  ];
  openPopup(tile, {
    role: 'menu',
    anchor: { x, y, width: 0, height: 0 },
    items,
    choose: (index) => items[index].run(),
  });
}

/** A page's tooltip (its `title`), shown near the mouse as the browser shows it, after a moment still. */
function setTip(tile, title) {
  if (title && title === tile.tipTitle) return;
  tile.tipTitle = title;
  clearTimeout(tile.tipTimer);
  const tip = tile.el.querySelector('.tip');
  tip.hidden = true;
  if (!title || !tile.mouse) return;
  tile.tipTimer = setTimeout(() => {
    tip.textContent = title;
    tip.hidden = false;
    const width = tile.canvas.clientWidth;
    tip.style.left = `${Math.max(0, Math.min(tile.mouse.x + 4, width - tip.offsetWidth))}px`;
    tip.style.top = `${tile.mouse.y + 20}px`;
  }, 600);
}

function onFrame(buffer) {
  const length = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  const tile = tileOf(header.lane);
  tile.frames.push([performance.now(), buffer.byteLength]);
  const type = header.type ?? 'image/jpeg';
  tile.pending = { header, image: new Blob([new Uint8Array(buffer, 4 + length)], { type }) };
  if (!tile.decoding) void paint(tile);
}

/** Paints the latest frame alone: the frames that came while one was being decoded are skipped. */
async function paint(tile) {
  tile.decoding = true;
  while (tile.pending) {
    const { header, image } = tile.pending;
    tile.pending = null;
    try {
      const bitmap = await createImageBitmap(image);
      if (tile.canvas.width !== bitmap.width || tile.canvas.height !== bitmap.height) {
        tile.canvas.width = bitmap.width;
        tile.canvas.height = bitmap.height;
      }
      tile.ctx.drawImage(bitmap, 0, 0);
      bitmap.close();
      tile.header = header;
    } catch (error) {
      console.warn('A frame did not decode:', error.message);
    }
  }
  tile.decoding = false;
}

setInterval(() => {
  const now = performance.now();
  for (const tile of lanes.values()) {
    tile.frames = tile.frames.filter(([at]) => now - at < 2000);
    const kilobytes = tile.frames.reduce((sum, [, bytes]) => sum + bytes, 0) / 2 / 1024;
    const size = tile.header ? ` · page ${tile.header.w} × ${tile.header.h}` : '';
    $('.foot .stream', tile.el).textContent =
      `${(tile.frames.length / 2).toFixed(1)} fps · ${kilobytes.toFixed(0)} KB/s${size}`;
  }
  if (run && !run.endedAt) renderTimeline();
}, 250);

const percent = (cpu) => `${Math.round(cpu)}%`;
const bytes = (n) => (n >= 1024 ** 3 ? `${(n / 1024 ** 3).toFixed(1)} GB` : `${Math.round(n / 1024 ** 2)} MB`);

/** A worker's CPU and memory in its tile, each part of it in the tooltip. */
function showUsage(tile) {
  const use = $('.use', tile.el);
  const usage = tile.usage;
  use.textContent = usage ? `CPU ${percent(usage.cpu)} · ${bytes(usage.memory)}` : '';
  use.title = usage
    ? [
        ...usage.parts.map(
          (part) =>
            `${part.name}${part.count > 1 ? ` (${part.count} processes)` : ''}: CPU ${percent(part.cpu)} · ${bytes(part.memory)}`,
        ),
        '',
        'CPU in percent of one core, over the last second.',
        memoryMeasure,
      ].join('\n')
    : '';
  renderUsage();
}

/** Every worker's CPU and memory together, in the header. */
function renderUsage() {
  const shown = [...lanes.values()].map((tile) => tile.usage).filter(Boolean);
  const cpu = shown.reduce((sum, usage) => sum + usage.cpu, 0);
  const memory = shown.reduce((sum, usage) => sum + usage.memory, 0);
  $('#usage').textContent = shown.length ? `Workers: CPU ${percent(cpu)} · ${bytes(memory)}` : '';
  const workers = shown.length === 1 ? '1 worker' : `${shown.length} workers`;
  $('#usage').title = shown.length ? `${workers}. CPU in percent of one core. ${memoryMeasure}` : '';
}

function renderTimeline() {
  if (!run) return;
  const end = run.endedAt ?? Date.now();
  const span = Math.max(end - run.startedAt, 10_000);
  $('#clock').textContent = `${((end - run.startedAt) / 1000).toFixed(0)} s`;
  const step = [5, 10, 15, 30, 60, 120, 300].find((s) => span / 1000 / s <= 8) ?? 600;
  const ticks = [];
  for (let s = 0; s * 1000 <= span; s += step) {
    const left = ((s * 1000) / span) * 100;
    // The last label ends at the axis's end rather than past it.
    const align = left > 96 ? ' class="end"' : '';
    ticks.push(`<span${align} style="left:${left}%">${s} s</span>`);
  }
  const laneIds = [...new Set(attempts.map((a) => a.lane))].sort((a, b) => a - b);
  const rows = laneIds.map((lane) => {
    const segments = attempts
      .filter((a) => a.lane === lane)
      .map((a) => {
        const title = tests.get(a.id)?.title ?? '';
        const left = ((a.begin - run.startedAt) / span) * 100;
        const width = (((a.end ?? end) - a.begin) / span) * 100;
        const label = `${title}${a.retry ? ` (retry ${a.retry})` : ''}`;
        const tip = `${label}: ${a.status}, ${(((a.end ?? end) - a.begin) / 1000).toFixed(1)} s`;
        return `<div class="seg ${a.status}" style="left:${left}%;width:${width}%" title="${escape(tip)}">${escape(label)}</div>`;
      })
      .join('');
    return `<div class="lane-row"><span class="l">Worker ${lane + 1}</span><div class="track">${segments}</div></div>`;
  });
  $('#lanes').innerHTML = rows.join('') + `<div class="ticks">${ticks.join('')}</div>`;
}
