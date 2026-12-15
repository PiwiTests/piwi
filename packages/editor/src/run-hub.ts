/**
 * The hub's WebSocket, for Piwi Picker (`@piwitests/core/run-hub`): the runs the editor started, as the run sessions
 * hold them (`run-sessions.ts`), followed and steered from the developer's own browser. It listens on `127.0.0.1`
 * alone, on a free port; a handshake is taken only on `HUB_PATH`, with the hub's own `Host` (its port, or one the
 * editor forwards to it from the browser's machine: `forwarded`) and a browser extension's `Origin`, and refused with
 * a status before any WebSocket opens. The first message must be `hello` with the token, compared in constant time,
 * within `HUB_HELLO_MS`. The token is in the service's discovery file, which only this user reads, and the editor's
 * Send to editor endpoint lists it to a request carrying the pairing's token: the paired Piwi Picker, and any process
 * of this user that holds that token (the runs the editor starts name it in `PIWI_EDITOR_SEND`). Another user's
 * processes and web pages are kept out; this user's own processes are not a boundary. A command is one of a closed
 * set, checked field by field and answered once, an answer whose sentence a surface may say in its own words with its
 * code (`HubAnswer.code`); nothing it asks evaluates code or reaches an instance, and none names
 * a file: `openTrace` starts the project's own Playwright on the one its worker names, once it passed the checks.
 * A subscribed connection hears every run as the editor does (first those live as it subscribes and, when it asks,
 * `recent`, those that ended in the last `HUB_RECENT_MS`), and counts as a surface that answers stops: while one
 * is, a stop no pause bar shows waits for it; one that only observes (`observe`: the desktop app's server, reading the
 * runs for its own surfaces) does not, and is refused every command but the reads (`OBSERVER_COMMANDS`). A failure no pause bar shows waits only in a run whose Hold failures is
 * on, which any connection turns over (`hold`); `follow`, a Runs window open, holds nothing. The code actions it starts at a stop (Assert, Assert a region,
 * Mock a request, `stop-actions.ts`) write their code in the editor, through its client: the answer says whether they
 * started, never the code, and each subscribed connection hears what each one came to, whichever surface started it
 * (`code`: that the code was sent to the client to write, with its warnings, or why it was refused once it started).
 * A connection watches a stopped page's live view (`view`): its frames come to it alone, at most `MAX_VIEW_FPS` a
 * second, the latest one once its socket is no longer backed up, none of a stop that ended or it stopped watching; it
 * plays its input on the page it watches (`input`, at most `MAX_VIEW_EVENT_RATE` events a second), and starts there,
 * at a stop no pause bar shows, the intents the bar's buttons start (`stop.intents` in each session it hears says
 * which a stop takes from it). The hub keeps no frame. Any connection picks the element under a point of an image of a
 * stopped page (`pick-at`). A person shares a run live on the team instance from a connection (`share`, after the
 * window's warning), or each run of the editor window until they stop (`share` with `scope: 'window'`, where the
 * host shares its window's runs, `sharesWindow`), and every subscribed connection hears how the run stands there
 * (`session.live`) and whether the window shares its runs (`share-window`). A connection
 * opens a lane's running test's trace so far in Playwright's trace viewer on this machine (`openTrace`), its answer a
 * sentence: the trace's path, which the lane's worker names to the hub alone, goes to no connection; one that came
 * through a port the client forwards is on another machine, and opens none. A connection the hub closes is cut a
 * second later when the other side does not answer the close, and only the open connections count toward its limits. Each subscribed WebSocket connection hears the other
 * live hubs of the machine (`peers`, from the host's `peers`: their addresses, never their tokens) after the runs, and
 * again each time the list changes, read every `PEERS_MS` while one is subscribed. A host may join a peer of its own transport (`join`:
 * the desktop app's window, behind the app's own token), which hears and commands the hub as a WebSocket connection
 * that said hello does, and counts toward none of the WebSocket's limits.
 */
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type RawData, type WebSocket } from 'ws';
import {
  HUB_CLOSE,
  HUB_FEATURES,
  type HubFeature,
  HUB_HELLO_MS,
  HUB_KEEPALIVE_MS,
  HUB_PATH,
  HUB_RECENT_MS,
  MAX_HUB_CLIENT,
  MAX_HUB_COMMAND,
  MAX_HUB_FRAME,
  MAX_HUB_MESSAGE,
  MAX_HUB_PENDING,
  MAX_HUB_PROJECT,
  MAX_HUB_ROOTS,
  MAX_HUB_WARNINGS,
  hubPeersOf,
  hubHostPort,
  isExtensionOrigin,
  parseHubCommand,
  parseHubHello,
  type HubAnswer,
  type HubAttempt,
  type HubCodeIntent,
  type HubCostMessage,
  type HubLaneCost,
  type HubWindowAction,
  type HubImageHead,
  type HubIntent,
  type HubMessage,
  type HubSession,
  type LiveHub,
  type ParsedHubCommand,
} from '@piwitests/core/run-hub';
import { LatestPacer, MAX_VIEW_EVENT_RATE, MAX_VIEW_FPS, RateWindow } from '@piwitests/core/run-view';
import type { RunControlResult, RunSession } from './protocol.js';
import { sameToken } from './recorder/handoff.js';
import {
  answerCodeOf,
  frameBytes,
  frameText,
  type FrameData,
  type InputResult,
  type LaneViewFrame,
  type LaneViewLayer,
  type RunSessions,
  type ViewFrame,
  type Viewer,
} from './run-sessions.js';
import type { StopActions, StopOutcome } from './stop-actions.js';

/** The connections a hub holds at once, and those among them that did not say `hello` yet. */
const MAX_CONNECTIONS = 16;
const MAX_UNAUTHENTICATED = 8;
/** What a connection may leave unread before it is dropped, in bytes. */
export const MAX_HUB_BUFFERED = 32 * 1024 * 1024;
/** How long a connection the hub closes has to answer the close before it is cut. */
const CLOSE_GRACE_MS = 1_000;
/** What a connection may leave unread before a frame waits for it, in bytes: the latest frame alone waits. */
const MAX_VIEW_BUFFERED = 1024 * 1024;
/** The workers a connection keeps the pace of frames for: the oldest is forgotten past it. */
const MAX_VIEW_PACERS = 32;
/** How often the hub reads the other live hubs while a WebSocket connection is subscribed. */
export const PEERS_MS = 5_000;
/** The runs that ended a `subscribe` with `recent` hears, at most. */
const MAX_RECENT = 5;

/** What a run session's view lacks for the Runs page: the command, the folder's label and the project. */
export interface HubRunInfo {
  command: string | null;
  label: string | null;
  project: string | null;
}

/**
 * The features a hub lists in `welcome`: `stop` only where its host can stop a run (`stopRun`), `trace` only where its
 * run sessions start Playwright's trace viewer (`opensTraces`) and the connection is on this machine, not `forwarded`,
 * `share-window` only where its host is an editor window that shares its runs until the person stops
 * (`sharesWindow`), and `person` only where its run sessions show a test that waits for a person (`showsPerson`).
 */
export function hubFeatures(
  options: Pick<RunHubOptions, 'stopRun' | 'sessions' | 'sharesWindow' | 'servesRunsWindow'>,
  forwarded = false,
): HubFeature[] {
  const features: HubFeature[] = HUB_FEATURES.filter(
    (feature) =>
      (feature !== 'stop' || !!options.stopRun) &&
      (feature !== 'trace' || (options.sessions.opensTraces && !forwarded)),
  );
  if (options.sharesWindow) features.push('share-window');
  if (options.sessions.showsPerson) features.push('person');
  if (options.servesRunsWindow?.()) features.push('runs-window');
  return features;
}

/** The commands a connection that observes (`observe`) may send: it reads the runs, and steers none of them. */
const OBSERVER_COMMANDS: ReadonlySet<string> = new Set(['subscribe', 'pausedPage', 'requests']);

/** Why any other command is refused to it. */
const OBSERVES_ONLY = 'This connection observes the runs: it cannot steer them.';

/** Why `openTrace` is refused to a connection that came through a port the client forwards. */
const TRACE_ELSEWHERE = "Playwright's trace viewer would open on the machine the run runs on, not this one.";

export interface RunHubOptions {
  sessions: RunSessions;
  /** The actions a stop takes: the intents, the responses the test kept and the one to mock. */
  actions: Pick<StopActions, 'action' | 'requests'>;
  /** What the Runs page shows of a run beside its workers. */
  runInfo(ref: string, root: string | null): HubRunInfo;
  /**
   * Where a stop's 0-based `line` of the file `uri` stands now, after the edits made since the run `ref` started, as
   * the editor shows it (`RunLines`); null keeps the run's line. Absent, every stop keeps the run's.
   */
  lineNow?(ref: string, uri: string, line: number): number | null;
  /** What `welcome` says of the service. */
  welcome(): { pid: number; version: string; client: string | null; roots: string[] };
  /**
   * A subscribed connection came or went: whether a stop no pause bar shows can be answered changed.
   */
  surfacesChanged(): void;
  /** The loopback ports the client forwards to the hub (`piwi/hub`), read at each handshake. */
  forwarded?(): readonly number[];
  /**
   * Answers a plain HTTP request on the hub's port (the Runs window's page and routes, `./runs-window-http.ts`), one
   * whose `Host` names this machine as a WebSocket's must; `forwarded`, it came through a port the client forwards.
   * False when it names nothing the host serves. Without it, every such request gets a 426.
   */
  serve?(req: http.IncomingMessage, res: http.ServerResponse, forwarded: boolean): boolean | Promise<boolean>;
  /** Whether `serve` serves the Runs window's page now: the hub's welcome then lists `runs-window`. */
  servesRunsWindow?(): boolean;
  /** A new pass to the Runs window's page (`runs-page`); null, or absent, while it serves none. */
  runsPagePass?(): string | null;
  /**
   * The live hubs of the machine, as the editors' discovery folder names them (this one among them or not): what
   * `peers` names, without their tokens. None when absent.
   */
  peers?(): readonly LiveHub[];
  /**
   * Stops the whole run `ref` as the tool that started it does (the `stop` command): the editor's client ends its task
   * or process, the desktop app's window its run. Absent, the hub leaves the `stop` feature out and refuses the command.
   */
  stopRun?(ref: string): Promise<RunControlResult>;
  /**
   * The host is an editor window whose runs a person may share until they stop (`share` with `scope: 'window'`): the
   * hub lists `share-window`, and tells each subscribed connection the window's state (`share-window`).
   */
  sharesWindow?: boolean;
  /** The token `hello` must carry: a new random one by default, the desktop app's own token in its server. */
  token?: string;
  /** Why the connections close as the hub does. */
  closing?: string;
  keepaliveMs?: number;
  helloMs?: number;
  peersMs?: number;
  /** How long a run that ended is sent to a `subscribe` with `recent`: `HUB_RECENT_MS` by default. */
  recentMs?: number;
}

/** How a peer the host joined hears the hub (`join`), whatever carries the messages. */
export interface HubTransport {
  /** Send one message, as the hub sends a WebSocket's. */
  send(message: HubMessage): void;
  /**
   * Send a frame of a stop or a lane as its message without the image and the JPEG's bytes, for a transport that
   * carries bytes; a transport without it gets the frame through `send`, its JPEG in base64.
   */
  image?(head: HubImageHead, data: Uint8Array): void;
  /** What it holds unsent, in bytes: a frame waits while it holds more than 1 MB. */
  buffered(): number;
  /** The hub lets the peer go: it closes, or holds more than `MAX_HUB_BUFFERED` unsent. */
  close(): void;
}

/** A peer the host joined to the hub: it commands the hub as a WebSocket connection does, until it leaves. */
export interface HubPeer {
  /** It, as a viewer of the live views it watches. */
  readonly viewer: Viewer;
  /**
   * The hub's answer to a command, as a WebSocket connection hears it; what follows it (`subscribe`'s runs) goes to
   * the transport.
   */
  command(command: ParsedHubCommand): Promise<HubAnswer>;
  /** It left: it watches nothing, and answers no stop, any more. */
  leave(): void;
}

/** A WebSocket connection's own state: whether it said hello, answered the last ping, and is being cut. */
interface Socket {
  socket: WebSocket;
  authenticated: boolean;
  /** It answered the last ping. */
  alive: boolean;
  /** It is cut once `CLOSE_GRACE_MS` passed, unless it closed by then. */
  cutting: boolean;
}

interface Connection {
  transport: HubTransport;
  /** Its WebSocket, for a connection the handshake took; null for a peer the host joined. */
  ws: Socket | null;
  /**
   * Its handshake named a port the client forwards to the hub (`forwarded`): it comes from another machine, the
   * browser's, where no trace viewer of this one shows.
   */
  forwarded: boolean;
  subscribed: boolean;
  /** It subscribed only to observe (`observe`): it answers no stop, and sends `OBSERVER_COMMANDS` alone. */
  observes: boolean;
  pending: number;
  /** It, as a viewer of the live views it watches. */
  viewer: Viewer;
  /** The pace of the frames it is sent, by run and worker (or lane): the latest one waits, no other. */
  frames: Map<string, LatestPacer<ViewFrame> | LatestPacer<LaneViewFrame>>;
  /** The input it sends, in events a second. */
  input: RateWindow;
  /** It left: its WebSocket closed, or the host let its peer go. */
  left: boolean;
  /** The `peers` message it heard last, as JSON; null before any. */
  peersHeard: string | null;
}

/** A WebSocket connection's tool, as presence names it: only a browser extension opens one. */
const PICKER: Viewer['who'] = { kind: 'picker', name: 'Piwi Picker' };

/** Cut a connection being closed once `CLOSE_GRACE_MS` passed, unless the other side closed it by then. */
function cutSoon(ws: Socket): void {
  if (ws.cutting) return;
  ws.cutting = true;
  setTimeout(() => ws.socket.terminate(), CLOSE_GRACE_MS).unref();
}

/** Close a connection saying why, cut if the other side does not answer the close. */
function closeWith(ws: Socket, code: number, reason: string): void {
  ws.socket.close(code, reason);
  cutSoon(ws);
}

/** A WebSocket as the hub sends on it: a socket that left more than `MAX_HUB_BUFFERED` unread is dropped. */
function socketTransport(socket: WebSocket): HubTransport {
  return {
    send: (message) => {
      if (socket.readyState !== socket.OPEN) return;
      if (socket.bufferedAmount > MAX_HUB_BUFFERED) {
        socket.terminate();
        return;
      }
      socket.send(JSON.stringify(message));
    },
    buffered: () => socket.bufferedAmount,
    close: () => socket.terminate(),
  };
}

/** A handshake refused before any WebSocket opens: the status alone, and the socket closed once it is sent. */
function refuse(socket: Duplex, status: number, reason: string): void {
  socket.once('finish', () => socket.destroy());
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
}

/** `text`, cut to `max` characters with the cut marked; null stays null. */
function cut(text: string | null, max: number): string | null {
  return text !== null && text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A text frame's text. */
function textOf(data: RawData): string {
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

export class RunHub {
  private readonly connections = new Set<Connection>();
  /** The runs that ended, as each was sent last, newest first: `MAX_RECENT` at most, of the last `recentMs`. */
  private recent: Array<{ session: HubSession; at: number }> = [];
  private readonly keepalive: ReturnType<typeof setInterval>;
  private readonly peerTimer: ReturnType<typeof setInterval> | null;

  private constructor(
    private readonly server: http.Server,
    private readonly sockets: WebSocketServer,
    readonly port: number,
    readonly token: string,
    private readonly options: RunHubOptions,
  ) {
    this.keepalive = setInterval(() => this.beat(), options.keepaliveMs ?? HUB_KEEPALIVE_MS);
    this.keepalive.unref();
    this.peerTimer = options.peers ? setInterval(() => this.pushPeers(), options.peersMs ?? PEERS_MS) : null;
    this.peerTimer?.unref();
  }

  /** The address Piwi Picker connects to: `ws://127.0.0.1:<port>/piwi/hub`. */
  get url(): string {
    return `ws://127.0.0.1:${this.port}${HUB_PATH}`;
  }

  /** Listens on a free port of `127.0.0.1`; null when the machine refuses one. */
  static async open(options: RunHubOptions): Promise<RunHub | null> {
    // Headers that take longer than 5 s, checked each second, or hold more than 8 KiB close the connection.
    let opened: RunHub | null = null;
    const server = http.createServer({ maxHeaderSize: 8192, connectionsCheckingInterval: 1000 }, (req, res) => {
      void (opened?.request(req, res) ?? Promise.resolve(false)).then((answered) => {
        if (answered || res.headersSent) return;
        req.resume();
        res.writeHead(426, { Connection: 'close', 'Content-Length': '0' });
        res.end();
      });
    });
    server.headersTimeout = 5000;
    server.requestTimeout = 10_000;
    server.keepAliveTimeout = 1000;
    server.maxConnections = 64;
    const sockets = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_HUB_FRAME,
      perMessageDeflate: false,
      clientTracking: false,
    });
    const listening = await new Promise<boolean>((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(0, '127.0.0.1', () => resolve(true));
    });
    if (!listening) {
      server.close();
      return null;
    }
    server.on('error', () => {});
    server.on('clientError', (_error, socket) => socket.destroy());
    server.unref();
    const port = (server.address() as AddressInfo).port;
    const hub = new RunHub(server, sockets, port, options.token ?? randomBytes(24).toString('base64url'), options);
    opened = hub;
    server.on('upgrade', (req, socket, head) => hub.upgrade(req, socket, head));
    return hub;
  }

  /** Whether a connection hears the runs (`subscribe`), not only to observe them, and so can answer a stop. */
  answersStops(): boolean {
    for (const connection of this.connections) if (connection.subscribed && !connection.observes) return true;
    return false;
  }

  /** Whether the editor window shares its runs changed: every subscribed connection hears it (`share-window`). */
  shareWindowChanged(on: boolean): void {
    if (!this.options.sharesWindow) return;
    for (const connection of this.connections) {
      if (connection.subscribed) this.send(connection, { type: 'share-window', on });
    }
  }

  /**
   * A run changed: every subscribed connection hears it, with what each stop takes from it. A run that ended is kept
   * for the connections that subscribe with `recent` later.
   */
  push(session: RunSession): void {
    let view: HubSession | null = null;
    if (session.ended) {
      view = this.view(session);
      const others = this.recentRuns().filter((run) => run.session.ref !== session.ref);
      this.recent = [{ session: view, at: Date.now() }, ...others].slice(0, MAX_RECENT);
    }
    for (const connection of this.connections) {
      if (!connection.subscribed) continue;
      view ??= this.view(session);
      this.send(connection, { type: 'session', session: this.forViewer(view, connection) });
    }
  }

  /** The runs that ended within the last `recentMs`, newest first. */
  private recentRuns(): Array<{ session: HubSession; at: number }> {
    const since = Date.now() - (this.options.recentMs ?? HUB_RECENT_MS);
    return this.recent.filter((run) => run.at >= since);
  }

  /**
   * A session as one connection hears it: each stop with what it takes from that connection now, and who is present,
   * watches and drives, the connection itself marked `self`.
   */
  private forViewer(session: HubSession, connection: Connection): HubSession {
    const { sessions } = this.options;
    const present = sessions.presenceFor(session.ref, connection.viewer);
    const { presence: _presence, ...rest } = session;
    return {
      ...rest,
      ...(present?.presence.length ? { presence: present.presence } : {}),
      workers: session.workers.map(({ watchers: _watchers, assistant: _assistant, ...worker }) => {
        const own = present?.workers.get(worker.worker);
        const seen = {
          ...(own?.watchers.length ? { watchers: own.watchers } : {}),
          ...(own?.assistant ? { assistant: own.assistant } : {}),
        };
        if (!worker.stop) return { ...worker, ...seen };
        const { driver: _driver, ...stop } = worker.stop;
        return {
          ...worker,
          ...seen,
          stop: {
            ...stop,
            intents: sessions.stopIntentsOf(session.ref, worker.worker, connection.viewer),
            ...(own?.driver ? { driver: own.driver } : {}),
          },
        };
      }),
    };
  }

  /** A connection started or stopped watching a stop of a run: it hears the run again, with what its stops take now. */
  private resend(connection: Connection, ref: string): void {
    if (!connection.subscribed) return;
    const session = this.options.sessions.current().find((s) => s.ref === ref);
    if (session) this.send(connection, { type: 'session', session: this.forViewer(this.view(session), connection) });
  }

  /**
   * A frame of a live view a connection watches: sent at most `MAX_VIEW_FPS` a second for each worker, the latest one
   * once the connection's socket left less than `MAX_VIEW_BUFFERED` unread, and only while the connection watches the
   * stop it shows.
   */
  private frame(connection: Connection, frame: ViewFrame): void {
    this.pace(connection, `${frame.ref} ${frame.worker}`, frame, MAX_VIEW_FPS, (latest) => {
      // A frame of a stop that ended, or that the connection stopped watching, waits no more.
      if (!this.options.sessions.viewing(connection.viewer, latest.ref, latest.worker, latest.since)) return;
      if ('refused' in latest) return this.send(connection, { type: 'frame', ...latest });
      const { data, ...head } = latest;
      this.sendImage(connection, { type: 'frame', ...head }, data);
    });
  }

  /**
   * A frame of a lane a connection watches: paced as a stop's frames are, at the pace the connection asked of the lane
   * (`laneFpsOf`), and sent only while it watches the lane and its worker stands where the frame shows.
   */
  private laneFrame(connection: Connection, frame: LaneViewFrame): void {
    const fps = this.options.sessions.laneFpsOf(connection.viewer, frame.ref, frame.lane);
    this.pace(connection, `${frame.ref} lane ${frame.lane}`, frame, fps, (latest) => {
      // A frame of a stop that ended, of a worker that left, or of a lane no longer watched waits no more.
      if (!this.options.sessions.laneFrameGoes(connection.viewer, latest)) return;
      const { pinned: _pinned, ...frame } = latest as LaneViewFrame & { pinned?: true };
      if ('refused' in frame) return this.send(connection, { type: 'lane-frame', ...frame });
      const { data, ...head } = frame;
      this.sendImage(connection, { type: 'lane-frame', ...head }, data);
    });
  }

  /**
   * A layer of a lane a connection watches and asked for, as its worker sent it, bounded as each layer is: dropped
   * while the connection's socket left more than `MAX_VIEW_BUFFERED` unread. The hub keeps none.
   */
  private laneLayer(connection: Connection, layer: LaneViewLayer): void {
    if (connection.transport.buffered() > MAX_VIEW_BUFFERED) return;
    this.send(connection, { type: 'lane-layer', ...layer });
  }

  /**
   * Send `frame` at most `fps` a second for its `key`, the latest one once the connection's socket left less than
   * `MAX_VIEW_BUFFERED` unread; `MAX_VIEW_PACERS` keys at most, the oldest let go. A key whose pace changed starts
   * afresh at the new one.
   */
  private pace<T>(connection: Connection, key: string, frame: T, fps: number, send: (latest: T) => void): void {
    const paced = `${key} ${fps}`;
    let pacer = connection.frames.get(paced) as LatestPacer<T> | undefined;
    if (!pacer) {
      for (const [other, old] of connection.frames) {
        if (!other.startsWith(`${key} `)) continue;
        old.close();
        connection.frames.delete(other);
      }
      pacer = new LatestPacer<T>({
        intervalMs: 1000 / fps,
        busy: () => connection.transport.buffered() > MAX_VIEW_BUFFERED,
        send,
      });
      connection.frames.set(paced, pacer as LatestPacer<ViewFrame> | LatestPacer<LaneViewFrame>);
      for (const [oldest, old] of connection.frames) {
        if (connection.frames.size <= MAX_VIEW_PACERS) break;
        old.close();
        connection.frames.delete(oldest);
      }
    }
    pacer.offer(frame);
  }

  /**
   * An attempt of a run's test began or ended: every subscribed connection hears it, with when its run began
   * (`started`), for the run's timeline.
   */
  attempt(ref: string, started: number, attempt: HubAttempt): void {
    for (const connection of this.connections) {
      if (connection.subscribed) this.send(connection, { type: 'attempt', ref, started, attempt });
    }
  }

  /** What each lane of a run costs the machine: every subscribed connection hears it. */
  cost(ref: string, memory: HubCostMessage['memory'], lanes: HubLaneCost[]): void {
    for (const connection of this.connections) {
      if (connection.subscribed) this.send(connection, { type: 'cost', ref, memory, lanes });
    }
  }

  /** What an action that writes code came to: every subscribed connection hears its sentence, never its code. */
  code(outcome: StopOutcome): void {
    const warnings = outcome.warnings.slice(0, MAX_HUB_WARNINGS).map((w) => cut(w, MAX_HUB_MESSAGE)!);
    const message: HubMessage = {
      type: 'code',
      ref: outcome.ref,
      worker: outcome.worker,
      since: outcome.since,
      action: outcome.action,
      ok: outcome.ok,
      message: cut(outcome.message, MAX_HUB_MESSAGE)!,
      ...(warnings.length > 0 ? { warnings } : {}),
    };
    for (const connection of this.connections) if (connection.subscribed) this.send(connection, message);
  }

  /** The service stops: every connection is closed, saying so, and every peer the host joined let go. */
  close(): void {
    clearInterval(this.keepalive);
    if (this.peerTimer) clearInterval(this.peerTimer);
    for (const connection of this.connections) {
      if (connection.ws) {
        closeWith(connection.ws, HUB_CLOSE.goingAway, this.options.closing ?? 'The editor service stopped.');
      } else {
        connection.transport.close();
        this.leave(connection);
      }
    }
    this.connections.clear();
    this.server.close();
    this.server.closeAllConnections();
  }

  /**
   * A peer of the host's own transport, which needs no handshake nor `hello`: the host checked who it is. It hears
   * nothing until it subscribes, commands the hub as a WebSocket connection does, and counts toward none of the
   * WebSocket's limits. `forwarded`: it reached the host through a port the client forwards, as a connection whose
   * handshake named one.
   */
  join(transport: HubTransport, who?: Viewer['who'], forwarded = false): HubPeer {
    const connection = this.connection(transport, null, who, forwarded);
    this.connections.add(connection);
    return {
      viewer: connection.viewer,
      command: (command) =>
        new Promise<HubAnswer>((resolve) => {
          if (connection.left) {
            return resolve({ type: 'answer', id: command.id, ok: false, message: 'The connection closed.' });
          }
          this.answer(connection, command, resolve).catch(() =>
            resolve({ type: 'answer', id: command.id, ok: false, message: 'The command could not be answered.' }),
          );
        }),
      leave: () => this.leave(connection),
    };
  }

  private connection(transport: HubTransport, ws: Socket | null, who?: Viewer['who'], forwarded = false): Connection {
    const connection: Connection = {
      transport,
      ws,
      forwarded,
      subscribed: false,
      observes: false,
      pending: 0,
      viewer: {
        frame: (frame) => this.frame(connection, frame),
        laneFrame: (frame) => this.laneFrame(connection, frame),
        laneLayer: (layer) => this.laneLayer(connection, layer),
        ...(who ? { who } : {}),
      },
      frames: new Map(),
      input: new RateWindow(MAX_VIEW_EVENT_RATE),
      left: false,
      peersHeard: null,
    };
    return connection;
  }

  /** A connection left: it watches nothing any more, and a subscribed one no longer answers stops. */
  private leave(connection: Connection): void {
    if (connection.left) return;
    connection.left = true;
    this.connections.delete(connection);
    // The last viewer of a stop has its view stop.
    this.options.sessions.unwatchAll(connection.viewer);
    for (const pacer of connection.frames.values()) pacer.close();
    connection.frames.clear();
    if (connection.subscribed && !connection.observes) this.options.surfacesChanged();
  }

  /**
   * A plain HTTP request: the host's (`serve`) when its `Host` names this machine at the hub's port or one the client
   * forwards, a 403 when it names another; false, having written nothing, for the 426 every other request gets.
   */
  private async request(req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
    const serve = this.options.serve;
    if (!serve) return false;
    const forwarded = this.options.forwarded?.() ?? [];
    const port = hubHostPort(req.headers.host, this.port, forwarded);
    if (port === null) {
      req.resume();
      res.writeHead(403, { Connection: 'close', 'Content-Length': '0' });
      res.end();
      return true;
    }
    try {
      return await serve(req, res, forwarded.includes(port));
    } catch {
      if (!res.headersSent) {
        res.writeHead(500, { Connection: 'close', 'Content-Length': '0' });
        res.end();
      } else res.destroy();
      return true;
    }
  }

  private upgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer): void {
    socket.on('error', () => socket.destroy());
    if (req.url !== HUB_PATH) return refuse(socket, 404, 'Not Found');
    // Another name for this machine (a page's DNS rebinding) or a page's origin never opens a WebSocket. A process of
    // this machine sends none (the desktop app's server): its `hello` holds the token as an extension's does.
    const forwarded = this.options.forwarded?.() ?? [];
    const origin = req.headers.origin;
    const port = hubHostPort(req.headers.host, this.port, forwarded);
    if (port === null || (origin !== undefined && !isExtensionOrigin(origin))) {
      return refuse(socket, 403, 'Forbidden');
    }
    // A connection being closed, however its close began (the other side's, a frame the library refused), holds no
    // place: it is cut within `CLOSE_GRACE_MS`. A peer the host joined holds none either.
    const open = [...this.connections].flatMap((c) => {
      if (!c.ws) return [];
      if (c.ws.socket.readyState === c.ws.socket.OPEN) return [c.ws];
      cutSoon(c.ws);
      return [];
    });
    const unauthenticated = open.filter((c) => !c.authenticated).length;
    if (open.length >= MAX_CONNECTIONS || unauthenticated >= MAX_UNAUTHENTICATED) {
      return refuse(socket, 503, 'Service Unavailable');
    }
    // A port the client forwards is the browser's machine's, even one of the same number as the hub's own.
    this.sockets.handleUpgrade(req, socket, head, (ws) => this.accept(ws, forwarded.includes(port)));
  }

  private accept(socket: WebSocket, forwarded: boolean): void {
    const ws: Socket = { socket, authenticated: false, alive: true, cutting: false };
    const connection = this.connection(socketTransport(socket), ws, PICKER, forwarded);
    this.connections.add(connection);
    const hello = setTimeout(
      () => closeWith(ws, HUB_CLOSE.helloTimeout, 'No hello in time.'),
      this.options.helloMs ?? HUB_HELLO_MS,
    );
    hello.unref();
    socket.on('message', (data: RawData, binary: boolean) => {
      // A connection being closed reads nothing more, the frames it sent with the one that closed it included.
      if (socket.readyState !== socket.OPEN) return;
      if (binary) return closeWith(ws, HUB_CLOSE.unsupported, 'Text frames only.');
      const text = textOf(data);
      if (!ws.authenticated) {
        const token = parseHubHello(text);
        if (token === null || !sameToken(token, this.token)) {
          return closeWith(ws, HUB_CLOSE.unauthorized, 'Not paired.');
        }
        clearTimeout(hello);
        ws.authenticated = true;
        const { client, roots, ...service } = this.options.welcome();
        this.send(connection, {
          type: 'welcome',
          ...service,
          client: cut(client, MAX_HUB_CLIENT),
          roots: roots.slice(0, MAX_HUB_ROOTS),
          keepaliveMs: this.options.keepaliveMs ?? HUB_KEEPALIVE_MS,
          features: hubFeatures(this.options, connection.forwarded),
        });
        return;
      }
      const command = parseHubCommand(text);
      if (!command) return closeWith(ws, HUB_CLOSE.malformed, 'Not a command.');
      void this.answer(connection, command, (answer) => this.send(connection, answer));
    });
    socket.on('pong', () => {
      ws.alive = true;
    });
    // A frame too long, or text that is not UTF-8: the library closes the connection with its code (1009, 1007).
    socket.on('error', () => cutSoon(ws));
    socket.on('close', () => {
      clearTimeout(hello);
      this.leave(connection);
    });
  }

  /** Answer a command once, through `respond`, before anything it sends after (a `subscribe`'s runs). */
  private async answer(
    connection: Connection,
    command: ParsedHubCommand,
    respond: (answer: HubAnswer) => void,
  ): Promise<void> {
    const reply = (result: RunControlResult, extra: Partial<HubAnswer> = {}) => {
      const code = answerCodeOf(result.message);
      respond({
        type: 'answer',
        id: command.id,
        ok: result.ok,
        message: cut(result.message, MAX_HUB_MESSAGE)!,
        ...(code ? { code } : {}),
        ...extra,
      });
    };
    if (command.type === 'unknown') {
      return reply({ ok: false, message: `Piwi does not know the command ${JSON.stringify(command.what)}.` });
    }
    if (command.type === 'invalid') return reply({ ok: false, message: command.message });
    if (connection.observes && !OBSERVER_COMMANDS.has(command.type))
      return reply({ ok: false, message: OBSERVES_ONLY });
    if (connection.pending >= MAX_HUB_PENDING) {
      return reply({ ok: false, message: 'Too many commands at once: wait for their answers.' });
    }
    connection.pending++;
    try {
      const { sessions } = this.options;
      switch (command.type) {
        case 'subscribe': {
          const live = sessions.current();
          const first = !connection.subscribed;
          connection.subscribed = true;
          if (first) connection.observes = command.observe === true;
          reply({ ok: true, message: live.length === 1 ? 'Following 1 run.' : `Following ${live.length} runs.` });
          for (const session of live) {
            this.send(connection, { type: 'session', session: this.forViewer(this.view(session), connection) });
          }
          for (const session of live) {
            const started = sessions.startedOf(session.ref);
            if (started === null) continue;
            for (const attempt of sessions.attemptsOf(session.ref)) {
              this.send(connection, { type: 'attempt', ref: session.ref, started, attempt });
            }
          }
          if (command.recent) {
            // Oldest first, as they ended; none of a ref that runs again now.
            for (const { session } of this.recentRuns().reverse()) {
              if (live.some((run) => run.ref === session.ref)) continue;
              this.send(connection, { type: 'session', session: this.forViewer(session, connection) });
            }
          }
          if (connection.ws) this.tellPeers([connection]);
          if (this.options.sharesWindow) {
            this.send(connection, { type: 'share-window', on: sessions.sharingWindow });
          }
          if (first && !connection.observes) this.options.surfacesChanged();
          return;
        }
        case 'follow':
          // A Runs window open: each run names it among those present.
          sessions.presentOn(connection.viewer, command.on);
          return reply({
            ok: true,
            message: 'Each run’s Hold failures says whether a failure no pause bar shows waits at its line.',
          });
        case 'runControl':
          if (command.action !== 'pause' && command.action !== 'give-up' && command.since === null) {
            return reply({ ok: false, message: 'The command needs the stop it answers.' });
          }
          return reply(
            sessions.control({
              ref: command.ref,
              worker: command.worker,
              action: command.action,
              since: command.since,
            }),
          );
        case 'pausedPage': {
          const { image } = await sessions.pausedPage({ ref: command.ref, worker: command.worker, what: 'image' });
          return reply(
            image
              ? { ok: true, message: 'The stopped page.' }
              : {
                  ok: false,
                  message:
                    'No image: the worker is not stopped, cannot tell which page it stopped in, or did not answer in time.',
                },
            { image },
          );
        }
        case 'requests': {
          const listed = await this.options.actions.requests({
            ref: command.ref,
            worker: command.worker,
            since: command.since,
          });
          return reply(listed, { requests: listed.requests });
        }
        case 'mock':
          return reply(
            await this.options.actions.action({
              ref: command.ref,
              worker: command.worker,
              since: command.since,
              action: 'mock',
              request: command.request,
            }),
          );
        case 'view': {
          const { ref, worker, since, on } = command;
          const watched = await sessions.watch({ ref, worker, since, on }, connection.viewer);
          reply(watched);
          return this.resend(connection, ref);
        }
        case 'input': {
          if (!connection.input.take(command.events.length)) {
            return reply({ ok: false, message: `Too much input: ${MAX_VIEW_EVENT_RATE} events a second at most.` });
          }
          let played: InputResult;
          if (command.since === null) {
            const { ref, worker, test } = command;
            played = await sessions.assistInput({ ref, worker, test }, connection.viewer, command.events);
          } else {
            const { ref, worker, since } = command;
            played = await sessions.input({ ref, worker, since }, connection.viewer, command.events);
          }
          return reply(played, played.overlay ? { overlay: played.overlay } : {});
        }
        case 'assist': {
          const { ref, lane, on } = command;
          reply(await sessions.assist({ ref, lane }, connection.viewer, on));
          return this.resend(connection, ref);
        }
        case 'person-done': {
          if (!sessions.showsPerson) return reply({ ok: false, message: 'This hub shows no wait for a person.' });
          return reply(sessions.personDone({ ref: command.ref, lane: command.lane }));
        }
        case 'runs-page': {
          const pass = this.options.runsPagePass?.() ?? null;
          if (!pass) return reply({ ok: false, message: 'This hub serves no Runs window.' });
          return reply({ ok: true, message: 'A pass to the Runs window.' }, { pass });
        }
        case 'pick-at': {
          const { ref, worker, since, x, y } = command;
          const picked = await sessions.pickAt({ ref, worker, since, x, y }, connection.viewer);
          return reply(picked, {
            locator: picked.locator,
            ...(picked.taken !== undefined ? { taken: picked.taken } : {}),
          });
        }
        case 'share': {
          if (command.scope !== 'window') {
            const shared = sessions.share({ ref: command.ref, on: command.on });
            return reply(shared, shared.ok ? { code: command.on ? 'share-on' : 'share-off' } : {});
          }
          if (!this.options.sharesWindow) {
            return reply({ ok: false, message: 'This hub shares one run at a time: share each run from its card.' });
          }
          return reply(
            sessions.share({ on: command.on, scope: 'window', ...(command.ref !== null ? { ref: command.ref } : {}) }),
          );
        }
        case 'hold':
          return reply(sessions.hold({ ref: command.ref, on: command.on }, 'person'));
        case 'stop':
          return reply(
            this.options.stopRun
              ? await this.options.stopRun(command.ref)
              : { ok: false, message: 'This hub cannot stop a run: stop it where it was started.' },
          );
        case 'drive': {
          const { ref, worker, since, on } = command;
          return reply(sessions.driveStop({ ref, worker, since }, connection.viewer, on));
        }
        case 'openTrace':
          if (connection.forwarded) return reply({ ok: false, message: TRACE_ELSEWHERE });
          // The answer is a sentence: the trace's path stays with the hub.
          return reply(await sessions.openTrace({ ref: command.ref, lane: command.lane }));
        case 'watch': {
          const { ref, lane, on, layers, page, pace } = command;
          const answer = await sessions.watchLane(
            { ref, lane, on, ...(layers ? { layers } : {}), ...(page ? { page } : {}), ...(pace ? { pace } : {}) },
            connection.viewer,
          );
          reply(answer);
          // A watch that lists the page's text asks for it now, merged with an ask the run sessions just made.
          if (answer.ok && on && layers?.includes('text')) void sessions.laneText({ ref, lane }, connection.viewer);
          return this.resend(connection, ref);
        }
        default:
          return reply(
            await this.options.actions.action(
              {
                ref: command.ref,
                worker: command.worker,
                since: command.since,
                action: command.type as HubIntent | HubCodeIntent | HubWindowAction,
              },
              connection.viewer,
            ),
          );
      }
    } finally {
      connection.pending--;
    }
  }

  /** A session as the Runs page reads it. */
  private view(session: RunSession): HubSession {
    const info = this.options.runInfo(session.ref, session.root);
    const started = this.options.sessions.startedOf(session.ref);
    return {
      ref: session.ref,
      root: session.root,
      label: info.label,
      command: cut(info.command, MAX_HUB_COMMAND),
      project: cut(info.project, MAX_HUB_PROJECT),
      workers: session.workers.map(({ takes: _takes, waiting, traces, pinned: _pinned, pages, ...worker }) => ({
        ...worker,
        // The page labels and the pin are the editor client's: a hub connection hears the pages as the worker lists them.
        ...(pages?.length ? { pages: pages.map(({ name: _name, size: _size, ...page }) => page) } : {}),
        ...(traces ? { traces: true as const } : {}),
        // Each surface names the stop's line where it stands now, as the editor does.
        ...(worker.stop
          ? {
              stop: {
                ...worker.stop,
                line: this.options.lineNow?.(session.ref, worker.stop.uri, worker.stop.line) ?? worker.stop.line,
              },
            }
          : {}),
        ...(waiting ? { waiting: { ...waiting, title: cut(waiting.title, MAX_HUB_MESSAGE) ?? '' } } : {}),
        intents: this.options.sessions.intentsOf(session.ref, worker.worker),
      })),
      ended: session.ended,
      ...(session.terminal ? { terminal: true } : {}),
      ...(session.runner ? { runner: true } : {}),
      ...(session.live
        ? {
            live: {
              ...session.live,
              refused: cut(session.live.refused, MAX_HUB_MESSAGE),
              stopped: cut(session.live.stopped, MAX_HUB_MESSAGE),
            },
          }
        : {}),
      ...(session.progress ? { progress: session.progress } : {}),
      ...(session.page ? { page: session.page } : {}),
      ...(session.hold ? { hold: { ...session.hold } } : {}),
      ...(started === null ? {} : { started }),
    };
  }

  /** The subscribed WebSocket connections hear the other live hubs when the list changed since they last did. */
  private pushPeers(): void {
    this.tellPeers([...this.connections].filter((c) => c.subscribed && c.ws));
  }

  /** Each of the connections hears the other live hubs, unless that is what it heard last. */
  private tellPeers(connections: Connection[]): void {
    if (!this.options.peers || connections.length === 0) return;
    let message: HubMessage;
    try {
      message = { type: 'peers', hubs: hubPeersOf(this.options.peers(), this.url) };
    } catch {
      return;
    }
    const json = JSON.stringify(message);
    for (const connection of connections) {
      if (connection.peersHeard === json) continue;
      connection.peersHeard = json;
      this.send(connection, message);
    }
  }

  /** Send a message through the connection's transport, which drops one that left too much unsent. */
  private send(connection: Connection, message: HubMessage): void {
    connection.transport.send(message);
  }

  /** A frame, as bytes to a transport that carries them, else its JPEG in base64 within the message. */
  private sendImage(connection: Connection, head: HubImageHead, data: FrameData): void {
    const { transport } = connection;
    if (transport.image) transport.image(head, frameBytes(data));
    else transport.send({ ...head, data: frameText(data) });
  }

  /** Each WebSocket that said hello hears a keepalive; one that did not answer the last ping is dropped. */
  private beat(): void {
    for (const connection of this.connections) {
      const { ws } = connection;
      if (!ws?.authenticated) continue;
      if (!ws.alive) {
        ws.socket.terminate();
        continue;
      }
      ws.alive = false;
      ws.socket.ping();
      this.send(connection, { type: 'keepalive' });
    }
  }
}
