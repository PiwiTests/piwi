// The Runs window the editor service's hub serves (`packages/editor/src/runs-window-http.ts`): a single-page app on the
// shared run layer under `/runs/`. `nuxt generate` writes its files, which the editor service's build copies beside
// its bundle (`runs-window/`), so the window has no server of its own.
export default defineNuxtConfig({
  extends: ['../../packages/run-ui'],
  modules: ['@nuxt/ui', '@vueuse/nuxt'],
  ssr: false,
  css: ['~/assets/css/main.css'],
  colorMode: { storageKey: 'piwi-runs-window-color-mode' },
  app: { baseURL: '/runs/', head: { title: 'Runs window · Piwi' } },
  // Every icon the window and the layer name is bundled: the window asks no icon service.
  icon: {
    provider: 'none',
    fallbackToApi: false,
    clientBundle: { scan: { globInclude: ['**/*.{vue,ts}'] }, sizeLimitKb: 256 },
  },
  devtools: { enabled: false },
  telemetry: false,
  compatibilityDate: '2025-02-23',
});
