// What the dashboard's windows add to the live view of their runs (`RunViewHost` of the run-ui layer): a page of a
// lane in a window of its own (`openDesktopPageWindow`), a stop's place as a link that opens the file in the editor, loaded once a stop shows one, and
// **Inspect** of a watched lane, whose pages the desktop app's server reads from the test's own trace
// (`useDesktopLaneInspects`, shown by `DesktopRunLaneInspect`); the code of a stop comes to the window to copy.
import { openDesktopPageWindow } from '~/utils/desktop-runs-window';

export default defineNuxtPlugin((nuxtApp) => {
  nuxtApp.vueApp.provide(RUN_VIEW_HOST, {
    pageWindow: openDesktopPageWindow,
    placeLink: markRaw(defineAsyncComponent(() => import('~/components/shared/OpenInIdeLink.vue'))),
    inspect: {
      ...useDesktopLaneInspects().reader,
      view: markRaw(defineAsyncComponent(() => import('~/components/desktop/DesktopRunLaneInspect.vue'))),
      title:
        'The page at each call of this test, as a document, with a locator picker, read from its own trace on this machine',
    },
    codeToCopy: true,
  });
});
