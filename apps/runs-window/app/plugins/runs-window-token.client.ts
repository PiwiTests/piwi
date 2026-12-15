/**
 * The hub's token, which the page's address carries in its fragment (`#token=`, `runsWindowUrl` of the editor service),
 * kept for this tab alone (`sessionStorage`), so a reload finds it, and taken off the address once the router has
 * read it. Every request to the hub's routes then carries it (`setRunHubToken`), before any other plugin opens the
 * stream.
 */
const KEY = 'piwi-runs-window-token';

export default defineNuxtPlugin({
  name: 'runs-window-token',
  enforce: 'pre',
  setup(nuxtApp) {
    const given = new URLSearchParams(window.location.hash.slice(1)).get('token');
    let kept: string | null = null;
    try {
      if (given) sessionStorage.setItem(KEY, given);
      kept = sessionStorage.getItem(KEY);
    } catch {
      // A frame whose storage is off keeps the token for this load alone.
    }
    setRunHubToken(given ?? kept);
    if (given) {
      nuxtApp.hook('app:mounted', () => {
        const router = useRouter();
        void router.replace({ query: router.currentRoute.value.query, hash: '' });
      });
    }
  },
});
