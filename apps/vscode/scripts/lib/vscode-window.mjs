// A real VS Code window with the built extension, driven by Playwright's Electron support: the launcher and the
// window helpers the screenshot script (`take-screenshots.mjs`) and the nightly suite (`tests/e2e/`) share. VS Code
// is the one `@vscode/test-electron` downloads into `.vscode-test/`, at `VSCODE_VERSION` unless `VSCODE_TEST_VERSION`
// names another: the workbench's DOM (class names, the quick input's rows) moves between versions, so the version is
// moved on purpose. On Linux without a display, run under Xvfb.
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createRequire } from 'node:module';
import { downloadAndUnzipVSCode, resolveCliPathFromVSCodeExecutablePath } from '@vscode/test-electron';

const require = createRequire(import.meta.url);
const { _electron: electron } = require('playwright');

/** The VS Code release the window opens, until `VSCODE_TEST_VERSION` names another (`stable`, `insiders`, `1.x.y`). */
export const VSCODE_VERSION = '1.143.1';

/** The user settings of the window: quiet, no telemetry, no updates, no AI features, CodeLens on. */
const SETTINGS = {
  'workbench.colorTheme': 'Default Dark Modern',
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.enableExperiments': false,
  'workbench.welcomePage.walkthroughs.openOnInstall': false,
  'workbench.statusBar.visible': true,
  'workbench.layoutControl.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'window.commandCenter': true,
  'window.title': '${activeEditorShort}${separator}${rootName}',
  'window.newWindowDimensions': 'maximized',
  'window.titleBarStyle': 'custom',
  'window.zoomLevel': 0,
  'editor.fontFamily': "'JetBrains Mono', monospace",
  'editor.fontSize': 14,
  'editor.lineHeight': 22,
  'editor.minimap.enabled': false,
  'editor.codeLens': true,
  'editor.renderWhitespace': 'none',
  'editor.scrollBeyondLastLine': false,
  'editor.cursorBlinking': 'solid',
  'editor.lightbulb.enabled': 'onCode',
  'extensions.ignoreRecommendations': true,
  'extensions.autoUpdate': false,
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'update.showReleaseNotes': false,
  'security.workspace.trust.enabled': false,
  'git.openRepositoryInParentFolders': 'never',
  'git.enabled': false,
  'chat.disableAIFeatures': true,
  'chat.commandCenter.enabled': false,
  'terminal.integrated.showExitAlert': false,
  'typescript.tsserver.log': 'off',
};

/**
 * Opens `workspace` in VS Code with the extension at `extensionPath` under development, a fresh profile and no other
 * extension, with `env` over this process's environment and `settings` over the quiet ones; waits until the workbench
 * shows Piwi's status bar item. VS Code is taken from `cachePath` (`.vscode-test/` of the current folder by default).
 * `close` closes the window and deletes the profile; `codePath` and `userDataDir` reach the running window from
 * another process (`code --user-data-dir … --open-url …`, as the system's handler of `vscode://` links runs it).
 * A window that does not come up is closed with its profile, unless `keepOnFailure`: the error then carries it as
 * `error.window` (`page` missing when no window opened), for the caller to keep its screen and logs, then close it.
 * `vsix` installs the packaged extension in its place, as a person has it, and `storage` seeds the profile's own state
 * (`key` to its JSON value) before the window opens, such as the status bar's hidden entries.
 */
export async function launchVSCode({
  extensionPath,
  workspace,
  env = {},
  scale = 1,
  cachePath,
  settings = {},
  keepOnFailure = false,
  vsix = null,
  storage = {},
}) {
  const version = process.env.VSCODE_TEST_VERSION || VSCODE_VERSION;
  const codePath = await downloadAndUnzipVSCode(cachePath ? { version, cachePath } : version);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-vscode-user-'));
  fs.mkdirSync(path.join(userDataDir, 'User'), { recursive: true });
  fs.writeFileSync(
    path.join(userDataDir, 'User', 'settings.json'),
    JSON.stringify({ ...SETTINGS, ...settings }, null, 2),
  );
  if (Object.keys(storage).length) seedStorage(path.join(userDataDir, 'User', 'globalStorage'), storage);
  const extensionsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-vscode-ext-'));
  const removeProfile = () => {
    fs.rmSync(userDataDir, { recursive: true, force: true });
    fs.rmSync(extensionsDir, { recursive: true, force: true });
  };
  let app;
  let page;
  const close = async () => {
    await app?.close().catch(() => {});
    removeProfile();
  };
  try {
    if (vsix) {
      // The CLI of the downloaded build, whatever its platform and quality; Windows runs its `code.cmd` through a shell.
      const windows = process.platform === 'win32';
      const args = [
        '--no-sandbox',
        '--user-data-dir',
        userDataDir,
        '--extensions-dir',
        extensionsDir,
        '--install-extension',
        vsix,
      ];
      try {
        execFileSync(resolveCliPathFromVSCodeExecutablePath(codePath), windows ? args.map((arg) => `"${arg}"`) : args, {
          stdio: ['ignore', 'pipe', 'pipe'],
          timeout: 120_000,
          shell: windows,
        });
      } catch (error) {
        const said = `${error.stderr ?? ''}${error.stdout ?? ''}`.trim();
        throw new Error(`VS Code could not install ${vsix}: ${said || error.message}`);
      }
    }
    app = await electron.launch({
      executablePath: codePath,
      args: [
        ...(vsix ? [] : [`--extensionDevelopmentPath=${extensionPath}`]),
        `--user-data-dir=${userDataDir}`,
        `--extensions-dir=${extensionsDir}`,
        '--disable-workspace-trust',
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-updates',
        '--no-sandbox',
        '--disable-gpu',
        // The profile's secrets in a file of its own: without an OS keyring, the extension's SecretStorage never answers.
        '--password-store=basic',
        `--force-device-scale-factor=${scale}`,
        workspace,
      ],
      env: { ...process.env, ...env },
      timeout: 120_000,
    });
    page = await app.firstWindow();
    await page.locator('.monaco-workbench').waitFor({ timeout: 120_000 });
    await page.locator('.statusbar-item', { hasText: 'Piwi:' }).waitFor({ timeout: 120_000 });
    await closeSecondarySideBar(page);
    return { app, page, codePath, userDataDir, close };
  } catch (error) {
    if (keepOnFailure && app) error.window = { app, page, codePath, userDataDir, close };
    else await close();
    throw error;
  }
}

/** Writes `entries` into the state database VS Code keeps in `dir`, as the workbench writes its own. */
function seedStorage(dir, entries) {
  const { DatabaseSync } = require('node:sqlite');
  fs.mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path.join(dir, 'state.vscdb'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)');
    const insert = db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)');
    for (const [key, value] of Object.entries(entries)) insert.run(key, JSON.stringify(value));
  } finally {
    db.close();
  }
}

/** Runs a command by its palette title: the first row whose label starts with it. */
export async function command(page, title) {
  await page.keyboard.press('F1');
  const input = page.locator('.quick-input-widget input');
  await input.waitFor({ state: 'visible' });
  await input.fill(`>${title}`);
  const row = page
    .locator('.quick-input-list .monaco-list-row')
    .filter({
      has: page.locator('.label-name', { hasText: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }),
    })
    .first();
  await row.waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await row.click();
  await page.locator('.quick-input-widget').waitFor({ state: 'hidden' });
}

/** Opens a workspace file by its path. */
export async function openFile(page, file) {
  await page.keyboard.press('Control+P');
  const input = page.locator('.quick-input-widget input');
  await input.waitFor({ state: 'visible' });
  await input.fill(file);
  await page.locator('.quick-input-list .monaco-list-row').first().waitFor({ state: 'visible' });
  await page.waitForTimeout(250);
  await page.keyboard.press('Enter');
  await page.locator('.quick-input-widget').waitFor({ state: 'hidden' });
  await page.locator('.monaco-editor .view-lines').first().waitFor();
}

/** Puts the cursor at `line`, and at `column` on it. */
export async function goToLine(page, line, column = 1) {
  await page.keyboard.press('Control+G');
  const input = page.locator('.quick-input-widget input');
  await input.waitFor({ state: 'visible' });
  await input.fill(`:${line}:${column}`);
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
  await page.locator('.quick-input-widget').waitFor({ state: 'hidden' });
}

export async function settle(page, ms = 600) {
  await page.waitForTimeout(ms);
}

/** The bottom panel, hidden or shown. */
export async function showPanel(page, shown) {
  const panel = page.locator('.part.panel');
  if ((await panel.isVisible().catch(() => false)) !== shown) await page.keyboard.press('Control+J');
}

/** Hides the secondary side bar when it is open, as it is in a new profile. */
export async function closeSecondarySideBar(page) {
  const bar = page.locator('.part.auxiliarybar');
  if (await bar.isVisible().catch(() => false)) await command(page, 'View: Toggle Secondary Side Bar Visibility');
}

/** Closes the notification toasts, before a step opens a menu or a hover. */
export async function clearNotifications(page) {
  if (
    await page
      .locator('.notification-toast')
      .first()
      .isVisible()
      .catch(() => false)
  ) {
    await command(page, 'Notifications: Clear All Notifications');
  }
}
