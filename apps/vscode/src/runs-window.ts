/**
 * The Runs window the editor service's hub serves (`piwi/runsWindow`), in a webview panel that frames the page at the
 * address the browser's machine reaches it at (`runsWindowHere`): every worker of the window's runs live, their
 * timeline and their controls. Opened by **Open the Runs window**, and as the service asks (`piwi/openRunsWindow`): a
 * test waits for a person, who is told what it needs. One panel: opening it again brings it forward, showing the page
 * again when its address changed (the service started again, or another run is to show first), each address with a
 * pass of its own to the page.
 */
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import {
  HUB_REQUEST,
  OPEN_RUNS_WINDOW_NOTIFICATION,
  RUNS_WINDOW_REQUEST,
  type HubParams,
  type HubResult,
  type OpenRunsWindowParams,
  type RunsWindowParams,
  type RunsWindowResult,
} from '@piwitests/editor/protocol';
import { runsWindowHtml, showsRunsWindowAgain } from './glue';
import { runTargetArg } from './run-control';
import { runsWindowHere } from './send-listener';

const TITLE = 'Piwi: Runs window';
const NO_WINDOW = 'The Piwi service serves no Runs window: its hub is not listening.';
const NOT_HERE = 'The Runs window cannot open here: this remote window forwards no loopback address to it.';

/** An address of the page without its fragment, which holds a pass of its own each time. */
const pageOf = (address: string): string => address.split('#')[0]!;

export function registerRunsWindow(context: vscode.ExtensionContext, lc: LanguageClient): void {
  let panel: vscode.WebviewPanel | null = null;
  let shown = '';

  const show = async (url: string | null) => {
    if (!url) return void vscode.window.showWarningMessage(NO_WINDOW);
    const here = await runsWindowHere(url, vscode.env.remoteName, {
      external: async (address) => (await vscode.env.asExternalUri(vscode.Uri.parse(address))).toString(true),
      forward: async (port) => {
        const forwarded = (await lc.sendRequest<HubResult>(HUB_REQUEST, { forwarded: [port] } satisfies HubParams))
          .forwarded;
        if (!forwarded.includes(port)) throw new Error(NOT_HERE);
      },
    }).catch(() => null);
    if (!here) return void vscode.window.showWarningMessage(NOT_HERE);
    if (panel) {
      if (showsRunsWindowAgain(shown, here)) {
        panel.webview.html = runsWindowHtml(here);
        shown = pageOf(here);
      }
      panel.reveal(undefined, true);
      return;
    }
    const made = vscode.window.createWebviewPanel(
      'piwi.runsWindow',
      TITLE,
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      // The frame's page runs its own scripts; the panel's document has none (`runsWindowHtml`'s policy).
      { enableScripts: true, retainContextWhenHidden: true },
    );
    made.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'piwi.svg');
    made.webview.html = runsWindowHtml(here);
    shown = pageOf(here);
    made.onDidDispose(() => {
      if (panel === made) panel = null;
    });
    panel = made;
  };

  const open = async (ref?: string) => {
    if (!lc.isRunning()) return void vscode.window.showWarningMessage(NO_WINDOW);
    const answer = await lc
      .sendRequest<RunsWindowResult>(RUNS_WINDOW_REQUEST, { ref: ref ?? null } satisfies RunsWindowParams)
      .catch(() => null);
    await show(answer?.url ?? null);
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('piwi.openRunsWindow', (arg?: unknown) => open(runTargetArg(arg)?.ref)),
    lc.onNotification(OPEN_RUNS_WINDOW_NOTIFICATION, (params: OpenRunsWindowParams) => {
      void show(params.url);
      void vscode.window.showInformationMessage(`A test waits for you: ${params.text}`);
    }),
    { dispose: () => panel?.dispose() },
  );
}
