// A Playwright config as the run window runs it, changed in each process that loads it: in a worker, its Chromium
// serves DevTools on a free port the run window is told, so the run window can show and drive its pages. The tests,
// their fixtures and the rest of the config stay as they are.
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const HOST = process.env.POC_HOST;
const TOKEN = process.env.POC_TOKEN ?? '';
/** The worker's slot in the run, the lane the run window shows it in; unset in Playwright's main process. */
const LANE = process.env.TEST_PARALLEL_INDEX;
const HEADED = process.env.POC_HEADED === '1';
const SCROLLBARS = process.env.POC_SCROLLBARS !== '0';
const REPORTER = fileURLToPath(new URL('./reporter.mjs', import.meta.url));

/** The config with the run window's changes, from the config module as `import` gives it. */
export async function wrapConfig(loaded) {
  const config = await (loaded && typeof loaded === 'object' && 'default' in loaded ? loaded.default : loaded);
  const port = HOST && LANE !== undefined ? await register(Number(LANE)) : null;
  const change = (use) => ({ ...use, headless: !HEADED, launchOptions: launchOptions(use.launchOptions ?? {}, port) });
  const top = config.use ?? {};
  return {
    ...config,
    reporter: HOST ? [...reporters(config.reporter), [REPORTER]] : config.reporter,
    ...(config.projects
      ? {
          projects: config.projects.map((project) => {
            const use = { ...top, ...project.use };
            return isChromium(use) ? { ...project, use: change(use) } : project;
          }),
        }
      : { use: isChromium(top) ? change(top) : top }),
  };
}

function isChromium(use) {
  return !use.connectOptions && (use.browserName ?? use.defaultBrowserType ?? 'chromium') === 'chromium';
}

/**
 * The launch options with the run window's: the DevTools port, a headed window off the screen (the run window shows
 * its page, and Pop out brings it back) and the scrollbars headless Chromium hides.
 */
function launchOptions(given, port) {
  const args = [...(given.args ?? [])];
  const ignored = given.ignoreDefaultArgs === true ? true : [...(given.ignoreDefaultArgs ?? [])];
  if (port) args.push(`--remote-debugging-port=${port}`);
  if (HEADED) args.push('--window-position=-16000,-16000', '--window-size=1300,860');
  if (SCROLLBARS && ignored !== true) ignored.push('--hide-scrollbars');
  return { ...given, args, ignoreDefaultArgs: ignored };
}

/** The config's reporters as a list, Playwright's default if it names none. */
function reporters(reporter) {
  if (Array.isArray(reporter)) return reporter;
  return [[reporter ?? (process.env.CI ? 'dot' : 'list')]];
}

/** Picks a free port for the worker's Chromium and tells the run window which lane it serves. */
async function register(lane) {
  const port = await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
  await fetch(`${HOST.replace(/^ws/, 'http')}/lane?token=${TOKEN}&lane=${lane}&port=${port}`, {
    method: 'POST',
  }).catch(() => {});
  return port;
}
