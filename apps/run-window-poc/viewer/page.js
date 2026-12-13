// A page window: one page of a worker at its real size, in a window of its own that can be resized (the page then
// shows smaller, never bigger). Once that page closes, the window shows the page the worker's tile shows.
import { $, newScreen, readFrame, screenMessage, setControl, takeFrame } from './screen.js';

const params = new URLSearchParams(location.search);
const lane = Number(params.get('lane'));
/** The page this window watches; null once it has closed: then the page the worker's tile shows. */
let watched = params.get('target') || null;
/** The lane's pages and the one its tile shows, as start.mjs sends them. */
let lanePages = { pages: [], shown: null };
let sized = false;

const socket = new WebSocket(
  `ws://${location.host}/?role=viewer&lane=${lane}&target=${encodeURIComponent(watched ?? '')}`,
);
socket.binaryType = 'arraybuffer';
const send = (message) => socket.readyState === WebSocket.OPEN && socket.send(JSON.stringify(message));
const screen = newScreen(document.body, lane, send);
screen.target = watched;
screen.onPaint = () => {
  // The first frame gives the page's viewport: the window takes its size.
  if (!sized) {
    sized = true;
    realSize();
  }
  fit();
};
socket.addEventListener('message', (event) =>
  typeof event.data === 'string' ? onMessage(JSON.parse(event.data)) : onFrame(event.data),
);
socket.addEventListener('close', () => {
  $('.state').textContent = 'start.mjs has stopped';
  $('.state').title = '';
});
$('.ctl').addEventListener('click', () => setControl(screen, !screen.control));
$('.real').addEventListener('click', realSize);
window.addEventListener('resize', fit);
renderBar();

function onMessage(message) {
  if (message.type === 'hello') message.pages.forEach(onMessage);
  else if (message.lane !== lane) return;
  else if (message.type === 'pages') setPages(message);
  else screenMessage(screen, message);
}

function setPages(message) {
  lanePages = message;
  if (watched && !message.pages.some((page) => page.id === watched)) {
    watched = null;
    send({ type: 'watch', lane, target: null });
  }
  screen.target = watched ?? message.shown;
  renderBar();
}

function onFrame(buffer) {
  const frame = readFrame(buffer);
  if (frame.header.lane !== lane || frame.header.target !== screen.target) return;
  takeFrame(screen, frame, buffer.byteLength);
}

/** The page at its real size, or smaller to fit the window: one page pixel is one pixel here at most. */
function fit() {
  const { header } = screen;
  if (!header) return;
  const main = $('main');
  const scale = Math.min(1, main.clientWidth / header.w, main.clientHeight / header.h);
  screen.canvas.style.width = `${Math.floor(header.w * scale)}px`;
  screen.canvas.style.height = `${Math.floor(header.h * scale)}px`;
  renderBar();
}

/** Sizes the window for the page to show at its real size, as far as the screen allows. */
function realSize() {
  const { header } = screen;
  if (!header) return;
  const main = $('main');
  window.resizeBy(header.w - main.clientWidth, header.h - main.clientHeight);
}

function renderBar() {
  const page = lanePages.pages.find((each) => each.id === screen.target);
  const { header } = screen;
  $('.name').textContent = `Worker ${lane + 1}`;
  const title = page?.title && page.title !== page.url ? page.title : '';
  $('.url').textContent = page?.url ?? '';
  $('.url').title = page?.url ?? '';
  $('.title').textContent = title;
  const zoom = header ? Math.round((screen.canvas.clientWidth / header.w) * 100) : 100;
  $('.size').textContent = header ? `${header.vw} × ${header.vh}${zoom < 100 ? ` at ${zoom}%` : ''}` : '';
  const state = $('.state');
  state.textContent = !page ? 'No page open' : watched ? '' : 'Follows the tile';
  state.title = watched ? '' : "The page this window opened has closed: it shows the page the worker's tile shows.";
  document.body.classList.toggle('closed', !page);
  document.title = `Worker ${lane + 1} · ${page?.title || page?.url || 'no page'}`;
}
