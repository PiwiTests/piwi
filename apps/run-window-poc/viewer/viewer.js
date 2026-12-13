// The run window's page: the suite's tests, a tile per worker showing its page live, and the run's timeline.
import {
  $,
  closePopup,
  escape,
  frameRate,
  newScreen,
  readFrame,
  screenMessage,
  setControl,
  takeFrame,
} from './screen.js';
import { showRunState } from './icon.js';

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
/** A page window's bar above the page, in CSS pixels (viewer/page.css). */
const PAGE_BAR = 34;
/** The browsers a worker can run, as the tile names them. */
const BROWSERS = { chromium: 'Chromium', firefox: 'Firefox', webkit: 'WebKit' };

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
        message.pages.forEach(onMessage);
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
    case 'pages': {
      const tile = tileOf(message.lane);
      tile.pages = message.pages;
      tile.target = message.shown;
      tile.browser = message.browser;
      renderPages(tile);
      showBrowser(tile);
      break;
    }
    case 'list-open':
    case 'menu-open':
    case 'pointer':
    case 'clipboard':
    case 'stream-end':
      if (lanes.has(message.lane)) screenMessage(lanes.get(message.lane), message);
      break;
    case 'usage': {
      const tile = lanes.get(message.lane);
      if (!tile) break;
      tile.usage = message.usage;
      showUsage(tile);
      break;
    }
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
  const has = (name) => parts.some(([part]) => part === name);
  if (has('running') || has('queued')) showRunState('running');
  else showRunState(['failed', 'flaky', 'passed'].find(has));
}

function tileOf(lane) {
  if (lanes.has(lane)) return lanes.get(lane);
  $('#grid .empty')?.remove();
  const el = document.createElement('div');
  el.className = 'tile idle';
  el.dataset.lane = lane;
  el.innerHTML = `<div class="bar"><span class="name">Worker ${lane + 1}</span><span class="browser"></span><span class="test"></span><span class="retry"></span>
    <button class="ctl" title="Send your mouse and keys to this page (Shift+Esc to stop)">Control</button>
    <button class="pop"></button><button class="big"></button></div>
    <div class="step"> </div>
    <div class="pages"></div>
    <div class="screen"><canvas tabindex="0"></canvas><span class="tip" hidden></span><span class="note" hidden>Your input reaches the page while the test runs · Shift+Esc to stop</span></div>
    <div class="foot"><span class="stream">Waiting for frames…</span><span class="use"></span></div>`;
  const after = [...lanes.values()].filter((t) => t.lane < lane).sort((a, b) => b.lane - a.lane)[0];
  if (after) after.el.after(el);
  else $('#grid').prepend(el);
  const tile = Object.assign(newScreen(el, lane, send), { el, test: null, popped: false, usage: null, pages: [] });
  tile.onPaint = () => showSize(tile);
  const pop = $('.pop', el);
  pop.textContent = 'Pop out';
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
  $('.pages', el).addEventListener('click', (event) => {
    const row = event.target.closest('.page[data-id]');
    if (!row) return;
    const page = tile.pages.find((each) => each.id === row.dataset.id);
    if (event.target.closest('.win')) openPageWindow(lane, page, row.classList.contains('shown') ? tile.header : null);
    else if (!row.classList.contains('shown')) send({ type: 'show', lane, target: row.dataset.id });
  });
  lanes.set(lane, tile);
  renderPages(tile);
  showBrowser(tile);
  layout();
  return tile;
}

/** The worker's browser, and whether its window can pop out: a headed Chromium's can. */
function showBrowser(tile) {
  $('.browser', tile.el).textContent = BROWSERS[tile.browser] ?? '';
  const pop = $('.pop', tile.el);
  const headed = (run?.settings ?? settings).headed;
  const other = tile.browser && tile.browser !== 'chromium';
  pop.disabled = !headed || other;
  if (other) pop.title = `Pop out moves a Chromium window: this worker runs ${BROWSERS[tile.browser] ?? tile.browser}`;
  else if (headed) pop.title = "Bring this worker's real window next to this one";
  else pop.title = 'Turn on Headed browsers in Settings and run again to pop a worker out';
}

/** The worker's pages, the one the tile shows on top and the others newest first: a click on one shows it instead. */
function renderPages(tile) {
  const shown = tile.pages.find((page) => page.id === tile.target);
  const others = tile.pages.filter((page) => page !== shown).reverse();
  const row = (page) => {
    const title = page.title && page.title !== page.url ? page.title : '';
    const isShown = page === shown;
    const tip = `${title ? `${title}\n` : ''}${page.url}${isShown ? '' : '\n\nClick to show this page in the tile'}`;
    return `<div class="page${isShown ? ' shown' : ''}" data-id="${escape(page.id)}" title="${escape(tip)}">
      <span class="url">${escape(page.url)}</span>${title ? `<span class="title">${escape(title)}</span>` : ''}
      ${isShown ? '<span class="size"></span>' : ''}
      <button class="win" title="Open this page in a window of its own, at its real size">⧉</button></div>`;
  };
  $('.pages', tile.el).innerHTML = shown
    ? [shown, ...others].map(row).join('')
    : '<div class="page none">No page open</div>';
  showSize(tile);
  if (tile.el.classList.contains('big')) fitBig(tile);
}

/** The viewport of the page the tile shows, in CSS pixels. */
function showSize(tile) {
  const size = $('.page.shown .size', tile.el);
  if (size) size.textContent = tile.header ? `${tile.header.vw} × ${tile.header.vh}` : '';
}

/**
 * A page in a window of its own, sized for its viewport (its window then sizes itself to it exactly), and as big as
 * the screen allows; `size` is the viewport if known.
 */
function openPageWindow(lane, page, size) {
  const { w, h } = size ?? { w: 1280, h: 720 };
  const url = `/page?lane=${lane}&target=${encodeURIComponent(page.id)}`;
  window.open(url, `page-${page.id}`, `popup,width=${w},height=${h + PAGE_BAR}`);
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
    if (isBig) fitBig(tile);
    if (isThumb && tile.control) setControl(tile, false);
    const button = $('.big', tile.el);
    button.textContent = isBig ? '⤡' : '⤢';
    button.title = isBig ? 'Show every worker the same size' : 'Show this worker big, the others beside it';
  }
}

/** The big tile's height beside its page: its page then fits the grid's height whatever the rows above it. */
function fitBig(tile) {
  tile.el.style.setProperty('--chrome', `${tile.el.offsetHeight - tile.canvas.offsetHeight}px`);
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

function onFrame(buffer) {
  const frame = readFrame(buffer);
  const tile = tileOf(frame.header.lane);
  // A frame of another page than the tile shows is one sent before the tile changed pages.
  if (tile.target && frame.header.target !== tile.target) return;
  tile.target = frame.header.target;
  takeFrame(tile, frame, buffer.byteLength);
}

setInterval(() => {
  for (const tile of lanes.values()) {
    const { fps, kilobytes } = frameRate(tile);
    $('.foot .stream', tile.el).textContent = `${fps.toFixed(1)} fps · ${kilobytes.toFixed(0)} KB/s`;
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
