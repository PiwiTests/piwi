/**
 * The versions every demo run reports, the same on each: the Piwi release (the reporter's, the desktop app's), the
 * Playwright the reporter is built and tested with, and the browsers that Playwright release installs. The seed
 * generator and the simulator read them from here, so a new release moves both at the next seed.
 */
import reporter from '../../../../packages/reporter/package.json' with { type: 'json' };
import playwright from 'playwright-core/package.json' with { type: 'json' };
import playwrightBrowsers from '../../../../node_modules/playwright-core/browsers.json' with { type: 'json' };

/** The Piwi release, which the reporter and the desktop app report. */
export const DEMO_PIWI_VERSION = reporter.version;

/** The Playwright release the reporter is built and tested with. */
export const DEMO_PLAYWRIGHT_VERSION = playwright.version;

/** The next minor release of Playwright, which a simulated upgrade reports. */
export const DEMO_NEXT_PLAYWRIGHT_VERSION = (() => {
  const [major, minor] = DEMO_PLAYWRIGHT_VERSION.split('.').map(Number);
  return `${major}.${minor + 1}.0`;
})();

/** The version of each browser engine that Playwright release installs. */
export const DEMO_BROWSER_VERSIONS = Object.fromEntries(
  ['chromium', 'firefox', 'webkit'].map((name) => {
    const browser = playwrightBrowsers.browsers.find((entry) => entry.name === name);
    if (!browser?.browserVersion) throw new Error(`Playwright ${DEMO_PLAYWRIGHT_VERSION} names no ${name} version`);
    return [name, browser.browserVersion];
  }),
);
