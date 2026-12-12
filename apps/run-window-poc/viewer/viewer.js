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

let options = { headed: false, workers: 0, fps: 0 };
const tests = new Map();
const lanes = new Map();
let attempts = [];
let run = null;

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
      options = message.options;
      $('#mode').textContent =
        `${options.headed ? 'headed' : 'headless'} · ${options.workers} workers · ${options.fps} fps`;
      setTests(message.tests, message.listError);
      if (message.run) {
        startRun(message.run);
        message.run.events.forEach(onMessage);
      }
      break;
    case 'list':
      setTests(message.tests, message.listError);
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
    case 'worker-error':
      console.warn(`Worker ${message.lane + 1}: ${message.message}`);
      break;
  }
  renderSummary();
}

function setTests(list, listError) {
  const known = new Map(tests);
  tests.clear();
  for (const test of list) tests.set(test.id, { status: 'idle', ...known.get(test.id), ...test });
  renderList(listError);
}

function startRun(shown) {
  run = { startedAt: shown.startedAt, endedAt: null };
  attempts = [];
  for (const tile of lanes.values()) tile.el.remove();
  lanes.clear();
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
    <button class="pop"></button><button class="big" title="Expand">⤢</button></div>
    <div class="step"> </div>
    <div class="screen"><canvas tabindex="0"></canvas><span class="note" hidden>Your input reaches the page while the test runs · Shift+Esc to stop</span></div>
    <div class="foot">Waiting for frames…</div>`;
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
  };
  const pop = $('.pop', el);
  pop.textContent = 'Pop out';
  pop.disabled = !options.headed;
  pop.title = options.headed
    ? "Bring this worker's real window next to this one"
    : 'Start the run window with --headed to pop a worker out';
  pop.addEventListener('click', () => {
    tile.popped = !tile.popped;
    pop.textContent = tile.popped ? 'Send back' : 'Pop out';
    send({ type: 'popout', lane, back: !tile.popped, bounds: tile.popped ? popBounds(lane) : undefined });
  });
  $('.ctl', el).addEventListener('click', () => setControl(tile, !tile.control));
  $('.big', el).addEventListener('click', () => el.classList.toggle('big'));
  wireInput(tile);
  lanes.set(lane, tile);
  return tile;
}

function setControl(tile, on) {
  tile.control = on;
  tile.el.classList.toggle('control', on);
  $('.note', tile.el).hidden = !on;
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

function toPage(tile, event) {
  const rect = tile.canvas.getBoundingClientRect();
  return {
    x: Math.round(((event.clientX - rect.left) / rect.width) * tile.header.w),
    y: Math.round(((event.clientY - rect.top) / rect.height) * tile.header.h),
  };
}

function wireInput(tile) {
  const { canvas, lane } = tile;
  const input = (event) => send({ type: 'input', lane, event });
  const active = () => tile.control && tile.header;
  const button = (e) => ['left', 'middle', 'right'][e.button] ?? 'left';
  let lastMove = 0;
  canvas.addEventListener('mousedown', (e) => {
    if (!active()) return;
    canvas.focus({ preventScroll: true });
    e.preventDefault();
    input({
      kind: 'mouse',
      action: 'down',
      button: button(e),
      clickCount: e.detail || 1,
      modifiers: modifiers(e),
      ...toPage(tile, e),
    });
  });
  canvas.addEventListener('mouseup', (e) => {
    if (!active()) return;
    input({
      kind: 'mouse',
      action: 'up',
      button: button(e),
      clickCount: e.detail || 1,
      modifiers: modifiers(e),
      ...toPage(tile, e),
    });
  });
  canvas.addEventListener('mousemove', (e) => {
    if (!active() || e.timeStamp - lastMove < 30) return;
    lastMove = e.timeStamp;
    input({ kind: 'mouse', action: 'move', modifiers: modifiers(e), ...toPage(tile, e) });
  });
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!active()) return;
      e.preventDefault();
      input({ kind: 'wheel', dx: e.deltaX, dy: e.deltaY, ...toPage(tile, e) });
    },
    { passive: false },
  );
  canvas.addEventListener('contextmenu', (e) => tile.control && e.preventDefault());
  for (const action of ['down', 'up']) {
    canvas.addEventListener(`key${action}`, (e) => {
      if (!tile.control) return;
      e.preventDefault();
      if (e.key === 'Escape' && e.shiftKey) {
        if (action === 'down') setControl(tile, false);
        return;
      }
      input({ kind: 'key', action, key: e.key, code: e.code, modifiers: modifiers(e) });
    });
  }
}

function onFrame(buffer) {
  const length = new DataView(buffer).getUint32(0, true);
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, length)));
  const tile = tileOf(header.lane);
  tile.frames.push([performance.now(), buffer.byteLength]);
  tile.pending = { header, jpeg: new Blob([new Uint8Array(buffer, 4 + length)], { type: 'image/jpeg' }) };
  if (!tile.decoding) void paint(tile);
}

/** Paints the latest frame alone: the frames that came while one was being decoded are skipped. */
async function paint(tile) {
  tile.decoding = true;
  while (tile.pending) {
    const { header, jpeg } = tile.pending;
    tile.pending = null;
    try {
      const bitmap = await createImageBitmap(jpeg);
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
    $('.foot', tile.el).textContent =
      `${(tile.frames.length / 2).toFixed(1)} fps · ${kilobytes.toFixed(0)} KB/s${size}`;
  }
  if (run && !run.endedAt) renderTimeline();
}, 250);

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
