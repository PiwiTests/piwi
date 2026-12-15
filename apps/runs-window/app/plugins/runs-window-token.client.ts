/**
 * The hub's token. The page's address carries a pass in its fragment (`#pass=`, `runsWindowUrl` of the editor
 * service), never the token: the plugin takes the pass off the address at once and trades it once for the token
 * (`RUNS_WINDOW_PASS_PATH`), so the address a browser keeps in its history opens nothing. The token is kept for this
 * tab alone (`sessionStorage`), so a reload finds it, and every request to the hub's routes then carries it
 * (`setRunHubToken`), before any other plugin opens the stream.
 */
const KEY = 'piwi-runs-window-token';
const PASS_PATH = '/api/runs-window/pass';

/** The token a pass trades for; null for a pass used, too old, or a hub that does not answer. */
async function trade(pass: string): Promise<string | null> {
  try {
    const response = await fetch(PASS_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pass }),
      cache: 'no-store',
    });
    if (!response.ok) return null;
    const { token } = (await response.json()) as { token?: unknown };
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

export default defineNuxtPlugin({
  name: 'runs-window-token',
  enforce: 'pre',
  async setup(nuxtApp) {
    const pass = new URLSearchParams(window.location.hash.slice(1)).get('pass');
    if (pass) {
      history.replaceState(history.state, '', `${window.location.pathname}${window.location.search}`);
      // The router read the address before this plugin: its route drops the fragment too.
      nuxtApp.hook('app:mounted', () => {
        const router = useRouter();
        void router.replace({ query: router.currentRoute.value.query, hash: '' });
      });
    }
    const traded = pass ? await trade(pass) : null;
    let kept: string | null = null;
    try {
      if (traded) sessionStorage.setItem(KEY, traded);
      kept = sessionStorage.getItem(KEY);
    } catch {
      // A frame whose storage is off keeps the token for this load alone.
    }
    setRunHubToken(traded ?? kept);
  },
});
