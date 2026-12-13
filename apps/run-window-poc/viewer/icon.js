// The windows' icons, drawn as an app's for the taskbar or the dock: the run window's, a grid of tiles with a dot for
// how the run goes, and a page window's, one browser window. start.mjs serves each as its page's icon, and the run
// window changes its dot as the run goes.

/** The dot's color for each state of a run. */
const DOTS = { running: '#5b8cff', passed: '#3fb950', flaky: '#d29922', failed: '#f85149' };

const BACKGROUND = `<defs><linearGradient id="bg" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="#2f3b5e"/><stop offset="1" stop-color="#161a27"/></linearGradient></defs>
<rect x="2" y="2" width="60" height="60" rx="14" fill="url(#bg)"/>
<rect x="2.5" y="2.5" width="59" height="59" rx="13.5" fill="none" stroke="#fff" stroke-opacity=".14"/>`;

const RUN = `<rect x="11" y="15" width="19" height="15" rx="3" fill="#5b8cff"/>
<path d="M18 19v7l6-3.5z" fill="#fff"/>
<rect x="34" y="15" width="19" height="15" rx="3" fill="#d8dcea" fill-opacity=".85"/>
<rect x="11" y="34" width="19" height="15" rx="3" fill="#d8dcea" fill-opacity=".85"/>
<rect x="34" y="34" width="19" height="15" rx="3" fill="#d8dcea" fill-opacity=".85"/>`;

const PAGE = `<rect x="10" y="13" width="44" height="38" rx="5" fill="#d8dcea"/>
<circle cx="16" cy="18.5" r="2" fill="#f85149"/><circle cx="22" cy="18.5" r="2" fill="#d29922"/>
<circle cx="28" cy="18.5" r="2" fill="#3fb950"/>
<rect x="13" y="24" width="38" height="24" rx="2.5" fill="#5b8cff"/>
<rect x="17" y="29" width="18" height="3" rx="1.5" fill="#fff" fill-opacity=".9"/>
<rect x="17" y="35" width="26" height="3" rx="1.5" fill="#fff" fill-opacity=".6"/>`;

/** An icon's SVG source: `kind` is `run` or `page`; `state` a run's (`running`, `passed`, `flaky`, `failed`) or none. */
export function iconSvg(kind, state) {
  const dot = DOTS[state]
    ? `<circle cx="50" cy="50" r="11" fill="${DOTS[state]}" stroke="#11131a" stroke-width="4"/>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">${BACKGROUND}${kind === 'page' ? PAGE : RUN}${dot}</svg>`;
}

/** Shows the run window's icon with the dot of a run's state, or none: its window's icon changes with it. */
export function showRunState(state) {
  const link = document.querySelector('link[rel=icon]');
  const href = DOTS[state] ? `data:image/svg+xml,${encodeURIComponent(iconSvg('run', state))}` : '/icon-run.svg';
  if (link.getAttribute('href') !== href) link.setAttribute('href', href);
}
