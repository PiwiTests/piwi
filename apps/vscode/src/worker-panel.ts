/**
 * "Piwi: worker N": a webview beside the editor that watches one worker's slot of a run (`piwi/laneView`), running or
 * stopped: the page of the test the worker there runs, a few images a second, through its tests and stops and the
 * worker Playwright starts in its place, the last image kept, dimmed, until the next one comes. At a stop of its test,
 * Interact sends clicks and keys to the page (`piwi/pageInput`) and Shift+click picks the element under it
 * (`piwi/pickAt`), as on the paused page; each stop, and each stretch the worker runs between them, is a view of its own
 * in the slot's document, so a message of the panel names the stop it was drawn for. Interact is offered once the
 * service accepts the watch, and stays on through the slot's next stops while the watch goes on; the person's first
 * click, key, wheel or pick drives the stop, and Interact going off gives it back (`piwi/driveStop`). One slot at a
 * time; a stop elsewhere never takes it over. The view ends while the panel is hidden and starts again as it shows. A
 * press, a key, text, the wheel or a pick at a stop make its slot the person's, and the panel hidden or closed offers
 * its held stops to the paused page as new ones (`hooks`). It also watches a CI run's lane through the team instance
 * (`piwi/ciWatch`, `piwi/ciFrame`), read-only: Watch alone, no Interact, input or pick, its caption from the CI
 * sessions, and why the watch ended said under it; a test of the lane held at its failure or paused for the run's
 * controllers shows above the image in the service's words (`ciLaneStop`), with the buttons the service offers:
 * **Let it go** (`piwi/ciLetGo`), **Pause**, **Resume** and **End the test** (`piwi/ciControl`), one asked in each state
 * of the lane (`CiAsks`), its answer said under the caption. One slot, local or CI, at a time. Under the image, the lane's layers
 * (`piwi/laneLayer`, `piwi/ciLayer`): Why it waits and Events, asked for while it watches, and Text and Filmstrip, asked
 * for while their section is open, kept for the slot it shows until the panel closes; the Events also go to the
 * **Piwi: Page** output, one line each, each test of the slot named as it begins (`PageLog`). **Open the trace so far**, beside
 * Watch and Interact while the slot's worker can open its running test's trace (`canOpenTrace`), and
 * `piwi.openTraceSoFar`, offered meanwhile (`piwi.runCanOpenTrace`), ask the service to open Playwright's trace viewer on
 * it (`piwi/openTrace`), one ask per slot (`TraceAsks`), and say its answer, with the worker it is for once the panel
 * shows another. The pure half is `run-control.ts`.
 */
import { setContextKey } from './context-keys';
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { LanguageClient } from 'vscode-languageclient/node';
import { isViewFrameData, readViewInput } from '@piwitests/core/run-view';
import { CiAsks } from '@piwitests/run-model/ci';
import { canOpenTrace } from '@piwitests/run-model/stop';
import {
  CI_FRAME_NOTIFICATION,
  CI_LAYER_NOTIFICATION,
  CI_CONTROL_REQUEST,
  CI_LET_GO_REQUEST,
  CI_WATCH_REQUEST,
  DRIVE_STOP_REQUEST,
  LANE_FRAME_NOTIFICATION,
  LANE_LAYER_NOTIFICATION,
  LANE_PIN_REQUEST,
  LANE_STREAM_REQUEST,
  LANE_VIEW_REQUEST,
  OPEN_TRACE_REQUEST,
  PAGE_INPUT_REQUEST,
  PICK_AT_REQUEST,
  type CiFrame,
  type CiLayer,
  type CiWatchParams,
  type LaneFrame,
  type LanePinParams,
  type LaneStreamResult,
  type LaneViewLayer,
  type LaneViewParams,
  type OpenTraceParams,
  type PickAtParams,
  type PickAtResult,
  type RunControlResult,
  type RunSession,
} from '@piwitests/editor/protocol';
import { editorWords } from '@piwitests/editor/words';
import {
  actsOnPage,
  ciKey,
  ciLaneCaption,
  ciCommandParams,
  ciLaneStop,
  ciNoteStands,
  ciStopPlace,
  ciStopShown,
  ciLaneKey,
  ciLaneRedraws,
  ciLaneLayersNote,
  ciLaneTakes,
  ciLaneTitle,
  frameIsCurrent,
  giveBackParams,
  imageClickOf,
  LANE_LAYER_PARTS,
  laneKeepsInteract,
  laneLayersAsked,
  laneLayersMessage,
  laneLayersNote,
  lanePagesRow,
  laneShown,
  layersAfterAnswer,
  NO_LANE_LAYERS,
  openTraceOffered,
  openTraceParams,
  PageLog,
  PageOutputLines,
  type PageLine,
  pagePoint,
  pausedPageHtml,
  pausedPageViewChange,
  picksOnImage,
  stopLensControls,
  traceAnswerText,
  TraceAsks,
  withLaneLayer,
  workerName,
  type CiLane,
  type CiSessions,
  type LaneLayerPart,
  type LaneLayersShown,
  type LaneSections,
  type LaneShown,
  type PausedPageView,
  type ShownImage,
  type ShownStop,
  type StreamedLaneFrame,
} from './run-control';
import { readLaneStream, type LaneStreamReader } from './lane-stream';

export interface WorkerPanel extends vscode.Disposable {
  /** Watch the slot `lane` of the run `ref` in the panel, opened beside the editor without focus; what came of it. */
  open(ref: string, lane: number): Promise<RunControlResult>;
  /** Watch a CI run's lane in the panel, read-only, opened beside the editor without focus; what came of it. */
  openCi(lane: CiLane): Promise<RunControlResult>;
  /** The CI sessions changed: what the panel says of the CI lane it shows follows. */
  ciChanged(sessions: CiSessions): void;
  /** Whether the panel shows the slot `lane` of the run `ref`, in sight, and watches it. */
  watches(ref: string, lane: number): boolean;
  /** The editor group the panel shows in while in sight; undefined otherwise. */
  column(): vscode.ViewColumn | undefined;
  /** The sessions changed: what the panel says of its slot follows, `stops` at their lines now. */
  changed(sessions: ReadonlyMap<string, RunSession>, stops: readonly ShownStop[]): void;
  /** What the panel shows; null while it is closed. */
  view(): PausedPageView | null;
  /** A message of the panel's script: the view turned on or off, Interact, input, a pick. */
  message(message: unknown): Promise<void>;
  /**
   * **Open the trace so far** for the slot the panel shows (`piwi/openTrace`): the service's answer, said as a message,
   * a warning when it is not `ok`.
   */
  openTrace(): Promise<RunControlResult>;
}

const NO_ANSWER = 'The editor service did not answer.';

/** A worker's page's tab icon, the paused page's and the worker panel's: Watch's eye, in each theme's color. */
export function workerPageIcon(extensionUri: vscode.Uri): { light: vscode.Uri; dark: vscode.Uri } {
  return {
    light: vscode.Uri.joinPath(extensionUri, 'media', 'worker-page.svg'),
    dark: vscode.Uri.joinPath(extensionUri, 'media', 'worker-page-dark.svg'),
  };
}

/** What the run view hears of the panel. */
interface WorkerPanelHooks {
  /** The person sent a press, a key, text, the wheel or a pick to `stop`'s page (`actsOnPage`). */
  acted(stop: ShownStop): void;
  /** The panel was hidden or closed, or stopped watching: the stops it showed may go to the paused page. */
  changed(): void;
  /**
   * The service accepted the panel's watch of the slot `lane` of the run `ref`: the slot's page is the panel from now
   * on, its stop the paused page showed included.
   */
  watching(ref: string, lane: number): void;
}

export function createWorkerPanel(
  context: vscode.ExtensionContext,
  lc: LanguageClient,
  hooks: WorkerPanelHooks,
): WorkerPanel {
  let panel: vscode.WebviewPanel | null = null;
  let target: { ref: string; lane: number } | null = null;
  /** The CI run's lane shown in place of a local slot, the CI sessions it is captioned from, and its watch. */
  let ciTarget: CiLane | null = null;
  let ciSessions: CiSessions = new Map();
  let ciWatching: CiWatchParams | null = null;
  let sessions: ReadonlyMap<string, RunSession> = new Map();
  let stops: readonly ShownStop[] = [];
  let lane: LaneShown = { worker: null, stop: null, caption: '' };
  /** The person keeps Watch on: the view starts again as the panel shows. */
  let wantOn = true;
  let watching: LaneViewParams | null = null;
  /** The views drawn, counted (a slot, then each stop of it): a message of the panel's script names the one it was on. */
  let shown = 0;
  let image: ShownImage | null = null;
  /** The frames the lane stream brought, counted: the view's script makes an address of each new one alone. */
  let streamed = 0;
  /** The lane stream, open or opening, which brings the watched lane's frames as bytes. */
  let laneStream: LaneStreamReader | 'opening' | null = null;
  /** Counts the asks for the lane stream, so only the last one's answer opens it. */
  let laneAsks = 0;
  let imageOf: { worker: number; test: string | null; since: string | null } | null = null;
  /** What the last pick or input came to; why the worker sends no image now, until one comes. */
  let note: string | null = null;
  let refused: string | null = null;
  /** The service accepted the watch: Interact is offered, and input goes to the page, only then. */
  let accepted = false;
  /** The service opened the CI watch: a change of its layers goes on it only then. */
  let ciAccepted = false;
  /**
   * **Let it go**, **Pause**, **Resume** and **End the test** asked of each CI lane, one in each state of the lane: its
   * buttons off from the ask until that state changes, the lane shows anything new after the instance took it, or the
   * ask is refused.
   */
  const ciAsks = new CiAsks();
  /** The lane's state the note under the caption was said in, when a CI lane's button gave it; null otherwise. */
  let noteState: string | null = null;
  /** A page of the slot asked for (`piwi/lanePin`) waits for the service's answer: the row of pages is off meanwhile. */
  let pinAsking = false;
  /** Interact is on: kept through the slot's next stops while the watch goes on, off at a stop that takes no input. */
  let interacting = false;
  /** The stop Interact was last on for, which Interact going off gives back. */
  let interactAt: ShownStop | null = null;
  let view: PausedPageView | null = null;
  /** The extension disposes of the panel: nothing is shown again. */
  let disposed = false;
  /** The lane's layers as they came, for the slot shown; the sections open, which ask for theirs; the JPEGs posted. */
  let layers: LaneLayersShown = NO_LANE_LAYERS;
  let sections: LaneSections = { text: false, filmstrip: false };
  let posted = new Set<string>();
  /** Why the page's text asked again did not come, until the next text. */
  let textNote: string | null = null;
  /** The page's text asked again waits for the service's answer: Take the text again is off meanwhile. */
  let textAsking = false;
  /** The layers the watch asked last, as text: a change of the sections asks again when they differ. */
  let layersSent = '';
  /** Open the trace so far's asks waiting for the service's answer, one per slot: that slot's button is off meanwhile. */
  const traceAsks = new TraceAsks();
  /** What `piwi.runCanOpenTrace` was set to last: it is set again only when it changes. */
  let traceOffered = false;
  /** **Piwi: Page**: what the watched slot's page says, one line each, its tests named as they begin. */
  const pageLog = new PageLog();
  /** A plain output channel, which no log file keeps, holding its last `MAX_PAGE_LINES` (`PageOutputLines`). */
  let pageOutput: vscode.OutputChannel | null = null;
  const pageLines = new PageOutputLines();
  const writePage = (lines: PageLine[]) => {
    if (!lines.length) return;
    pageOutput ??= vscode.window.createOutputChannel('Piwi: Page');
    const written = pageLines.add(lines);
    if ('replace' in written) pageOutput.replace(written.replace);
    else for (const line of written.append) pageOutput.appendLine(line);
  };

  const script = () =>
    panel!.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'dist', 'paused-page.js')).toString();

  /**
   * Offer **Piwi: Open the trace so far** (`piwi.runCanOpenTrace`) while the panel's slot can open its trace and no ask
   * of it waits (`openTraceOffered`).
   */
  const offerTrace = () => {
    const offered = !!panel && openTraceOffered(view);
    if (offered === traceOffered) return;
    traceOffered = offered;
    setContextKey('piwi.runCanOpenTrace', offered);
  };

  /** The view as it stands, posted to the panel's script, or drawn anew for a new slot (`fresh`). */
  const draw = (fresh = false) => {
    if (ciTarget) {
      const stop = ciLaneStop(ciSessions, ciTarget);
      const laneKey = ciLaneKey(ciTarget);
      ciAsks.seen(laneKey, stop?.id ?? null, ciStopShown(stop));
      view = {
        image,
        caption: ciLaneCaption(ciSessions, ciTarget),
        note: refused ?? note,
        lane: true,
        ci: true,
        ciStop: stop ? { ...stop, asking: !!stop.id && ciAsks.asked(laneKey, stop.id) } : null,
        pick: null,
        live: { shown, on: !!ciWatching, input: false, interacting: false, clickCounts: false },
        layers: { ...sections, note: ciLaneLayersNote(layers), textAsking },
      };
      offerTrace();
      if (!panel) return;
      if (fresh) panel.webview.html = pausedPageHtml(view, randomBytes(16).toString('base64'), script());
      else void panel.webview.postMessage({ type: 'state', view });
      return;
    }
    const stop = lane.stop;
    // A page pinned in place of the one its test shows takes no input and no pick.
    const pinned = !!lane.worker?.pinned;
    const input = !!stop && stop.takes.includes('input') && accepted && !pinned;
    const current = !!imageOf && frameIsCurrent(imageOf, lane.worker);
    view = {
      image,
      caption: lane.caption,
      note: refused ?? note,
      lane: true,
      stale: !!image && !current,
      pick: stop && current && !pinned && picksOnImage(stop.takes, image) ? { shown } : null,
      live: {
        shown,
        on: !!watching,
        input,
        interacting,
        clickCounts: lane.worker?.takes.includes('input-clicks') ?? true,
      },
      // An action runs in the test's window at the stop the input goes to: Escape on the view goes to the page.
      acting: !!stop?.stop.acting,
      layers: { ...sections, note: laneLayersNote(lane.worker), textAsking },
      trace: lane.worker && canOpenTrace(lane.worker) ? { asking: traceAsks.asking(target) } : null,
      // At a stop, its controls, as on the paused page.
      controls: stop ? { shown, items: stopLensControls(stop) } : null,
      pages: accepted ? lanePagesRow(lane.worker, pinAsking) : null,
    };
    offerTrace();
    if (!panel) return;
    if (fresh) panel.webview.html = pausedPageHtml(view, randomBytes(16).toString('base64'), script());
    else void panel.webview.postMessage({ type: 'state', view });
  };

  /** Post the parts of the layers that changed to the panel's script, the strip's JPEGs it lacks alone. */
  const postLayers = (parts: readonly LaneLayerPart[]) => {
    if (!panel || !parts.length) return;
    // The script lets go of the images the strip no longer holds: a later test's call of the same id is posted again.
    if (parts.includes('strip'))
      posted = new Set(layers.strip.flatMap((image) => (posted.has(image.call) ? [image.call] : [])));
    const message = laneLayersMessage(shown, layers, parts, posted, textNote);
    for (const call of Object.keys(message.images ?? {})) posted.add(call);
    void panel.webview.postMessage(message);
  };

  /** A layer of the slot or CI lane the panel watches, kept and posted as it changes what the panel shows. */
  const heardLayer = (layer: Parameters<typeof withLaneLayer>[1]) => {
    const noted = ciTarget ? ciLaneLayersNote(layers) : null;
    const next = withLaneLayer(layers, layer);
    layers = next.shown;
    if (next.changed.includes('text')) textNote = null;
    postLayers(next.changed);
    // A CI lane's note goes as the first of its layers comes.
    if (ciTarget && ciLaneLayersNote(layers) !== noted) draw();
  };

  /** The layers start anew for another slot or CI lane. */
  const forgetLayers = () => {
    layers = NO_LANE_LAYERS;
    posted = new Set();
    textNote = null;
    layersSent = '';
  };

  /**
   * The sections open changed, or a watch was accepted: the watch asks for the layers they show when they differ from
   * those it asked last, the lane's view kept on.
   */
  const askLayers = () => {
    const asked = laneLayersAsked(sections);
    const sent = asked.join();
    if (sent === layersSent) return;
    const own = ciTarget ? (ciAccepted ? ciWatching : null) : accepted ? watching : null;
    if (!own) return;
    layersSent = sent;
    own.layers = asked;
    void lc
      .sendRequest<RunControlResult>(ciTarget ? CI_WATCH_REQUEST : LANE_VIEW_REQUEST, { ...own, on: true })
      .catch(() => null)
      .then((answer) => {
        // A refused change leaves the service's layers as they were: the next change of the sections asks again.
        if (own === (ciTarget ? ciWatching : watching)) layersSent = layersAfterAnswer(layersSent, sent, !!answer?.ok);
      });
  };

  /**
   * Ask the lane's worker for its page's text now, one ask at a time, Take the text again off until it is answered;
   * why not shows over the text.
   */
  const askText = async () => {
    const own = ciTarget ? ciWatching : watching;
    if (textAsking || !own || !sections.text || !(ciTarget ? ciAccepted : accepted)) return draw();
    textAsking = true;
    draw();
    const params = { ...own, on: true, layers: laneLayersAsked(sections), text: true };
    const answer = await lc
      .sendRequest<RunControlResult>(ciTarget ? CI_WATCH_REQUEST : LANE_VIEW_REQUEST, params)
      .catch(() => null);
    textAsking = false;
    draw();
    if (answer?.ok || (ciTarget ? ciWatching : watching) !== own) return;
    textNote = answer?.message ?? NO_ANSWER;
    postLayers(['text']);
  };

  /**
   * Ask the service to open Playwright's trace viewer on the slot's running test (`piwi/openTrace`), one ask per slot at
   * a time, and say its answer: an information message, else a warning, naming its worker when the panel shows another
   * slot by then.
   */
  const openTrace = (): Promise<RunControlResult> => {
    const asked = openTraceParams(target, !!ciTarget);
    if ('none' in asked) {
      void vscode.window.showWarningMessage(`Piwi: ${asked.none}`);
      return Promise.resolve({ ok: false, message: asked.none });
    }
    const params: OpenTraceParams = asked;
    const waiting = traceAsks.waitingFor(params);
    if (waiting) return waiting;
    const answered = traceAsks.ask(params, () =>
      lc
        .sendRequest<RunControlResult>(OPEN_TRACE_REQUEST, params)
        .catch(() => null)
        .then((answer) => answer ?? { ok: false, message: NO_ANSWER }),
    );
    draw();
    return answered.then((said) => {
      draw();
      const text = `Piwi: ${traceAnswerText(params, ciTarget ? null : target, said.message)}`;
      if (said.ok) void vscode.window.showInformationMessage(text);
      else void vscode.window.showWarningMessage(text);
      return said;
    });
  };

  /**
   * A button of the CI lane the panel shows, as the service offers it: **Let it go** (`piwi/ciLetGo`), **Pause**,
   * **Resume** or **End the test** (`piwi/ciControl`), one asked in each state of the lane (`CiAsks`): the buttons stay
   * off until the lane's state changes, or come back on after a refusal. The answer is said under the caption while the
   * panel shows the lane, a refusal as a warning too.
   */
  const ciCommand = async (command: unknown): Promise<void> => {
    const ci = ciTarget;
    const stop = ci ? ciLaneStop(ciSessions, ci) : null;
    const button = stop?.buttons.find((b) => b.command === command);
    if (!ci || !stop?.id || !button || !ciAsks.ask(ciLaneKey(ci), stop.id)) return;
    draw();
    const answer = await lc
      .sendRequest<RunControlResult>(
        button.command === 'let-go' ? CI_LET_GO_REQUEST : CI_CONTROL_REQUEST,
        ciCommandParams(ci, button.command),
      )
      .catch(() => null);
    if (!answer?.ok) ciAsks.refused(ciLaneKey(ci), stop.id);
    else ciAsks.took(ciLaneKey(ci), stop.id, ciStopShown(ciLaneStop(ciSessions, ci)));
    const said = answer?.message ?? NO_ANSWER;
    if (ciTarget === ci) {
      note = said;
      noteState = stop.id;
      draw();
    }
    if (!answer?.ok) void vscode.window.showWarningMessage(`Piwi: ${said}`);
  };

  /** The held or paused test's place opened in the editor, at its line, beside the panel. */
  const openCiPlace = () => {
    const box = ciTarget ? ciLaneStop(ciSessions, ciTarget)?.box : null;
    const place = box ? ciStopPlace(box) : null;
    if (!place) return;
    const at = new vscode.Position(place.line, place.character);
    void vscode.window.showTextDocument(vscode.Uri.parse(place.uri), {
      selection: new vscode.Range(at, at),
      viewColumn: vscode.ViewColumn.One,
    });
  };

  const stopWatching = () => {
    const previous = watching;
    watching = null;
    accepted = false;
    ciAccepted = false;
    layersSent = '';
    if (previous) void lc.sendRequest(LANE_VIEW_REQUEST, { ...previous, on: false }).catch(() => undefined);
    const ci = ciWatching;
    ciWatching = null;
    if (ci) void lc.sendRequest(CI_WATCH_REQUEST, { ...ci, on: false }).catch(() => undefined);
  };

  /** Watch the CI lane shown, or stop: the service opens the instance's watch, and says why when it cannot. */
  const watchCi = async (on: boolean): Promise<RunControlResult> => {
    stopWatching();
    const ci = ciTarget;
    if (!on || !ci || !panel?.visible) {
      draw();
      return { ok: true, message: 'You no longer watch the CI run’s worker.' };
    }
    const asked = laneLayersAsked(sections);
    const params: CiWatchParams = {
      root: ci.root,
      runId: ci.runId,
      shard: ci.shard,
      lane: ci.lane,
      on: true,
      layers: asked,
    };
    ciWatching = params;
    layersSent = asked.join();
    note = null;
    refused = null;
    draw();
    const answer = await lc.sendRequest<RunControlResult>(CI_WATCH_REQUEST, params).catch(() => null);
    if (ciWatching !== params) return answer ?? { ok: false, message: NO_ANSWER };
    if (answer?.ok) {
      ciAccepted = true;
      // A section opened or closed while the watch opened asks for its layer now.
      askLayers();
    } else {
      ciWatching = null;
      // A request the service never answered may have opened the watch: it is let go.
      if (!answer) void lc.sendRequest(CI_WATCH_REQUEST, { ...params, on: false }).catch(() => undefined);
      note = answer?.message ?? NO_ANSWER;
      draw();
    }
    return answer ?? { ok: false, message: NO_ANSWER };
  };

  /**
   * Interact goes off: when it was on, the stop it was last on for is given back (`piwi/driveStop`, `on: false`), a
   * refusal said under the caption while the panel shows that stop.
   */
  const interactOff = () => {
    const stop = interacting ? interactAt : null;
    interacting = false;
    interactAt = null;
    if (!stop) return;
    const at = shown;
    void lc
      .sendRequest<RunControlResult>(DRIVE_STOP_REQUEST, giveBackParams(stop))
      .catch(() => null)
      .then((answer) => {
        if (answer?.ok || at !== shown || lane.stop?.stop.since !== stop.stop.since) return;
        note = answer?.message ?? NO_ANSWER;
        draw();
      });
  };

  /**
   * Opens the lane stream when none is open (`piwi/laneStream`): the service sends the watched lane's frames there as
   * bytes, and on `piwi/laneFrame` again once it ends. The panel closed ends it.
   */
  const openLaneStream = () => {
    if (laneStream || disposed) return;
    laneStream = 'opening';
    const ask = ++laneAsks;
    void lc
      .sendRequest<LaneStreamResult>(LANE_STREAM_REQUEST)
      .catch(() => null)
      .then((given) => {
        if (ask !== laneAsks || laneStream !== 'opening') return;
        laneStream = null;
        if (!given?.url || !given.token || !panel || disposed) return;
        const reader = readLaneStream(given.url, given.token, frame, () => {
          if (laneStream === reader) laneStream = null;
        });
        laneStream = reader;
      });
  };

  const closeLaneStream = () => {
    if (laneStream && laneStream !== 'opening') laneStream.close();
    laneStream = null;
    laneAsks++;
  };

  const watch = async (on: boolean): Promise<RunControlResult> => {
    if (ciTarget) return watchCi(on);
    // Each watch starts with Interact off, and Interact goes off with the watch.
    interactOff();
    stopWatching();
    const slot = target;
    if (!on || !slot || !panel?.visible) {
      draw();
      hooks.changed();
      return { ok: true, message: 'You no longer watch the worker.' };
    }
    openLaneStream();
    const asked = laneLayersAsked(sections);
    const params: LaneViewParams = { ...slot, on: true, layers: asked };
    watching = params;
    layersSent = asked.join();
    note = null;
    refused = null;
    draw();
    const answer = await lc.sendRequest<RunControlResult>(LANE_VIEW_REQUEST, params).catch(() => null);
    if (watching !== params) return answer ?? { ok: false, message: NO_ANSWER };
    if (answer?.ok) {
      accepted = true;
      draw();
      // A section opened or closed while the watch started asks for its layer now.
      askLayers();
      hooks.watching(params.ref, params.lane);
    } else {
      watching = null;
      note = answer?.message ?? NO_ANSWER;
      draw();
      hooks.changed();
    }
    return answer ?? { ok: false, message: NO_ANSWER };
  };

  /**
   * A button of the row of pages: the slot's page `page` shown in place of the one its test shows, or its test's again
   * (`piwi/lanePin`), Interact off first; the row is off until the service answers, and a refusal says why under the
   * caption. The service's next session says which page the view pins (`RunWorker.pinned`).
   */
  const pin = async (page: string | null) => {
    const slot = target;
    if (!slot || !watching || !accepted || pinAsking) return;
    interactOff();
    pinAsking = true;
    draw();
    const params: LanePinParams = { ...slot, ...(page === null ? {} : { page }) };
    const answer = await lc.sendRequest<RunControlResult>(LANE_PIN_REQUEST, params).catch(() => null);
    pinAsking = false;
    if (target === slot && !answer?.ok) note = answer?.message ?? NO_ANSWER;
    draw();
  };

  /** A click on the image at a stop: the element under it picked on the stopped page, as on the paused page. */
  const pick = async (message: unknown) => {
    const click = imageClickOf(message);
    const stop = lane.stop;
    if (!click || !view?.pick || click.shown !== view.pick.shown || !stop) return;
    const point = pagePoint(click, view.image);
    if (!point) return;
    note = 'Picking the element under the click…';
    draw();
    hooks.acted(stop);
    const params: PickAtParams = { ref: stop.ref, worker: stop.worker, since: stop.stop.since, ...point };
    const answer = await lc.sendRequest<PickAtResult>(PICK_AT_REQUEST, params).catch(() => null);
    if (click.shown !== shown) return;
    note = answer?.message ?? NO_ANSWER;
    draw();
  };

  const message = async (raw: unknown) => {
    const m = raw as Record<string, unknown> | null;
    if (!m || m.shown !== shown || !view) return;
    // A CI run's lane is read-only: nothing goes to its page.
    if (ciTarget && !ciLaneTakes(m)) {
      if (m.type === 'input') void panel?.webview.postMessage({ type: 'input-result', id: m.id, ok: false });
      return;
    }
    if (m.type === 'ready') {
      void panel?.webview.postMessage({ type: 'state', view });
      // A document drawn anew holds none of the layers: each part goes again, every JPEG of the strip with it.
      posted = new Set();
      return postLayers(LANE_LAYER_PARTS);
    }
    if (m.type === 'layers' && typeof m.text === 'boolean' && typeof m.filmstrip === 'boolean') {
      sections = { text: m.text, filmstrip: m.filmstrip };
      if (view?.layers) view.layers = { ...view.layers, ...sections };
      return askLayers();
    }
    if (m.type === 'text') return void askText();
    if (m.type === 'ci-command') return void ciCommand(m.command);
    if (m.type === 'ci-place') return openCiPlace();
    if (m.type === 'control') {
      const stop = lane.stop;
      const item = view.controls?.items.find((c) => c.command === m.command);
      if (stop && item)
        await vscode.commands.executeCommand(item.command, {
          ref: stop.ref,
          worker: stop.worker,
          since: stop.stop.since,
        });
      return;
    }
    if (m.type === 'trace') return void openTrace();
    if (m.type === 'pin' && (m.page === null || typeof m.page === 'string')) return void pin(m.page);
    if (m.type === 'view' && typeof m.on === 'boolean') {
      wantOn = m.on;
      return void watch(m.on);
    }
    if (m.type === 'interact' && typeof m.on === 'boolean') {
      // Interact on only routes the page's input: the person's first click, key, wheel or pick drives the stop.
      const stop = lane.stop;
      if (m.on && accepted && stop?.takes.includes('input') && !lane.worker?.pinned) {
        interacting = true;
        interactAt = stop;
      } else interactOff();
      return draw();
    }
    if (m.type === 'pick') return pick(raw);
    const refused = () => {
      if (m.type === 'input') void panel?.webview.postMessage({ type: 'input-result', id: m.id, ok: false });
    };
    const stop = lane.stop;
    if (!watching || !accepted || !stop || !panel?.visible) return refused();
    const events =
      m.type === 'release' ? [] : m.type === 'input' && view.live?.interacting ? readViewInput(m.events) : null;
    if (!events || typeof events === 'string') return refused();
    if (m.type === 'input' && actsOnPage(events)) hooks.acted(stop);
    const at = { ref: stop.ref, worker: stop.worker, since: stop.stop.since };
    const answer = await lc
      .sendRequest<RunControlResult>(PAGE_INPUT_REQUEST, { ...at, events, release: m.type === 'release' })
      .catch(() => null);
    if (m.type === 'input')
      void panel?.webview.postMessage({ type: 'input-result', id: m.id, ok: answer?.ok === true });
    // A refused batch may have held the `up` of a button sent down before it: what the page holds is let go.
    if (m.type === 'input' && !answer?.ok) {
      void lc.sendRequest(PAGE_INPUT_REQUEST, { ...at, events: [], release: true }).catch(() => undefined);
    }
    if (!answer?.ok && m.shown === shown) {
      note = answer?.message ?? NO_ANSWER;
      draw();
    }
  };

  const create = () => {
    const made = vscode.window.createWebviewPanel(
      'piwi.workerView',
      'Piwi: worker',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      // Find searches the page's text and the events.
      {
        enableScripts: true,
        enableFindWidget: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'dist')],
      },
    );
    made.iconPath = workerPageIcon(context.extensionUri);
    made.webview.onDidReceiveMessage((m: unknown) => void message(m));
    let visible = made.visible;
    made.onDidChangeViewState(() => {
      if (panel !== made) return;
      const change = pausedPageViewChange(visible, made.visible, wantOn);
      visible = made.visible;
      if (change === 'end') {
        interactOff();
        stopWatching();
        draw();
        hooks.changed();
      } else if (change === 'watch') void watch(true);
    });
    made.onDidDispose(() => {
      if (panel !== made) return;
      interactOff();
      stopWatching();
      closeLaneStream();
      panel = null;
      target = null;
      ciTarget = null;
      view = null;
      offerTrace();
      forgetLayers();
      if (!disposed) hooks.changed();
    });
    return made;
  };

  const frame = (f: LaneFrame | StreamedLaneFrame) => {
    if (!target || !watching || f.ref !== target.ref || f.lane !== target.lane || !panel?.visible) return;
    if ('refused' in f) {
      refused = f.refused;
      return draw();
    }
    if ('bytes' in f) image = { mime: 'image/jpeg', bytes: f.bytes, key: ++streamed, width: f.width, height: f.height };
    else if (isViewFrameData(f.data)) image = { mime: 'image/jpeg', data: f.data, width: f.width, height: f.height };
    else return;
    refused = null;
    imageOf = { worker: f.worker, test: f.test, since: f.since };
    draw();
  };

  /** An image of the CI lane watched, why none shows, or why its watch ended (Watch then shows off). */
  const ciFrame = (f: CiFrame) => {
    const ci = ciTarget;
    const own = ciWatching;
    if (!ci || !own || !panel?.visible) return;
    if (f.root !== ci.root || f.runId !== ci.runId || f.shard !== ci.shard || f.lane !== ci.lane) return;
    if ('ended' in f) {
      ciWatching = null;
      refused = null;
      note = f.ended;
    } else if ('refused' in f) refused = f.refused;
    else {
      if (!isViewFrameData(f.data)) return;
      refused = null;
      image = { mime: 'image/jpeg', data: f.data };
    }
    draw();
  };

  /** A layer of the slot the panel watches, asked for by its sections. */
  const laneLayer = (l: LaneViewLayer) => {
    if (!target || !watching || l.ref !== target.ref || l.lane !== target.lane || !panel?.visible) return;
    if (l.layer === 'events') writePage(pageLog.event(l, sessions));
    heardLayer(l);
  };

  /** A layer of the CI lane the panel watches, asked for by its sections. */
  const ciLayer = (l: CiLayer) => {
    const ci = ciTarget;
    if (!ci || !ciWatching || !panel?.visible) return;
    if (l.root !== ci.root || l.runId !== ci.runId || l.shard !== ci.shard || l.lane !== ci.lane) return;
    heardLayer(l);
  };

  const subscriptions = [
    lc.onNotification(LANE_FRAME_NOTIFICATION, frame),
    lc.onNotification(CI_FRAME_NOTIFICATION, ciFrame),
    lc.onNotification(LANE_LAYER_NOTIFICATION, laneLayer),
    lc.onNotification(CI_LAYER_NOTIFICATION, ciLayer),
  ];

  return {
    async open(ref, slot) {
      if (!panel) panel = create();
      else panel.reveal(vscode.ViewColumn.Beside, true);
      panel.title = editorWords('worker.title', { n: slot + 1 });
      if (ciTarget || target?.ref !== ref || target.lane !== slot) {
        ciTarget = null;
        // Another slot's view turns Interact off.
        interactOff();
        stopWatching();
        target = { ref, lane: slot };
        pinAsking = false;
        shown++;
        image = null;
        imageOf = null;
        note = null;
        refused = null;
        forgetLayers();
        lane = laneShown(sessions.get(ref), slot, stops);
        draw(true);
      }
      wantOn = true;
      return watching ? { ok: true, message: `You watch ${workerName(slot).toLowerCase()}.` } : watch(true);
    },
    async openCi(ci) {
      if (!panel) panel = create();
      else panel.reveal(vscode.ViewColumn.Beside, true);
      panel.title = ciLaneTitle(ci);
      const same =
        ciTarget?.root === ci.root &&
        ciTarget.runId === ci.runId &&
        ciTarget.shard === ci.shard &&
        ciTarget.lane === ci.lane;
      if (!same) {
        interactOff();
        // Another CI lane takes the place of the one watched on the service's side: no word of the one before.
        if (ciTarget) ciWatching = null;
        stopWatching();
        target = null;
        ciTarget = ci;
        noteState = null;
        shown++;
        image = null;
        imageOf = null;
        note = null;
        refused = null;
        forgetLayers();
        lane = { worker: null, stop: null, caption: '' };
        draw(true);
      }
      wantOn = true;
      return ciWatching ? { ok: true, message: 'You watch the CI run’s worker.' } : watch(true);
    },
    ciChanged(now) {
      ciSessions = now;
      if (!ciTarget) return;
      // What a button came to stands in the lane's state it was asked in alone.
      if (!ciNoteStands(noteState, ciLaneStop(now, ciTarget))) {
        note = null;
        noteState = null;
        draw();
      }
      // The service ends the watch with the run's session, and Watch shows off.
      if (!now.has(ciKey(ciTarget))) ciWatching = null;
      if (ciLaneRedraws(view, ciLaneCaption(now, ciTarget), !!ciWatching, ciLaneStop(now, ciTarget))) draw();
    },
    view: () => (panel ? view : null),
    message,
    openTrace,
    watches(ref, slot) {
      return !!panel?.visible && !!watching && watching.ref === ref && watching.lane === slot;
    },
    column: () => (panel?.visible ? panel.viewColumn : undefined),
    changed(now, at) {
      sessions = now;
      stops = at;
      if (!target) return;
      const before = lane.stop?.stop.since ?? null;
      lane = laneShown(now.get(target.ref), target.lane, at);
      // The service ends the view with the run, and Interact goes off with it: a rerun under its ref starts off.
      if (!now.has(target.ref)) {
        interactOff();
        watching = null;
        accepted = false;
      }
      // Interact stays on through the slot's stops that take input and the stretches between them, never on a page
      // pinned in place of the test's.
      if (!laneKeepsInteract(interacting, lane.stop) || lane.worker?.pinned) interactOff();
      else if (lane.stop) interactAt = lane.stop;
      if (watching && panel?.visible) writePage(pageLog.lane(now, target.ref, target.lane));
      if ((lane.stop?.stop.since ?? null) === before) return draw();
      // A new stop, or the worker going on, is a view of its own, Interact kept: no message of the view before reaches
      // it. The document stays, with the layers and the strip's images it holds.
      shown++;
      note = null;
      draw();
    },
    dispose() {
      disposed = true;
      for (const subscription of subscriptions) subscription.dispose();
      pageOutput?.dispose();
      stopWatching();
      closeLaneStream();
      forgetLayers();
      panel?.dispose();
    },
  };
}
