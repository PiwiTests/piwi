/**
 * The Runs window's streams on a hub (`RunHub`): each window is a peer the host joins to the hub (`RunHub.join`),
 * subscribed at once, behind routes the host guards (`DESKTOP_RUN_EVENTS_PATH`, `DESKTOP_RUN_COMMANDS_PATH`). A
 * desktop shell's host (`./shell-runs.ts`) and the language server's hub (`./runs-window-http.ts`) serve the same
 * windows. A window hears first the id its commands name it by (`hello`), then what the host kept for a window that
 * opens later (`kept`: the codes and the picks of a shell), then each run, then that every run live was listed
 * (`listed`); then the hub's runs, codes, frames, layers, attempts and costs (`relayed`). Its commands are the hub's,
 * checked as a WebSocket's are (`parseHubCommand`), with two of its own: `show`, which holds a run's failures while a
 * window shows it, and `answer-ask`, which answers a teammate's ask to watch with not now.
 */
import { isUnattendedRef } from '@piwitests/core/run-channel';
import { parseHubCommand, type HubAnswer, type HubImageHead, type HubMessage } from '@piwitests/core/run-hub';
import { randomBytes } from 'node:crypto';
import {
  MAX_HUB_BUFFERED,
  type HubPeer,
  type RunHoldFailures,
  type RunHub,
  type RunSessions,
  type Viewer,
} from './run-host.js';
import { isDesktopRunViewer, type DesktopRunEvent } from './shell-run-events.js';

/** The window streams open at once; one more is refused. */
export const MAX_WINDOWS = 16;

/** A run's name on the channel, as the hub's commands name it. */
const REF = /^[\w-]{1,64}$/;

/**
 * What a window's stream takes: the events (the hub's, and those of a host that extends `ShellRuns`), what it holds
 * unsent in bytes, and its end.
 */
export interface DesktopRunSink<Event extends { type: string } = DesktopRunEvent> {
  send(event: Event): void;
  /**
   * A frame of a stop or a lane the window watches, as its message without the image and the JPEG's bytes, for a sink
   * that writes bytes; a sink without it gets the frame through `send`, its JPEG in base64.
   */
  image?(head: HubImageHead, data: Uint8Array): void;
  buffered(): number;
  close(): void;
}

/** What opens and commands a window's stream: what the routes of `./shell-runs-routes.ts` call. */
export interface RunWindows<HostEvent extends { type: string } = never> {
  openWindow(
    sink: DesktopRunSink<DesktopRunEvent | HostEvent>,
    forwarded?: boolean,
  ): Promise<{ viewer: string; close(): void } | null>;
  command(body: unknown): Promise<HubAnswer | null>;
}

export interface HubWindowsOptions<HostEvent extends { type: string }> {
  /** The hub, while it listens. */
  hub(): RunHub | null;
  sessions: RunSessions;
  /** Who a window is, as the hub names it to the others present. */
  who?: Viewer['who'];
  /** What a window that opens hears before the runs. */
  kept?(): readonly (DesktopRunEvent | HostEvent)[];
  /** A message of the hub's on its way to the window `viewer`'s stream. */
  relaying?(viewer: string, message: Extract<HubMessage, DesktopRunEvent>): void;
  /**
   * A command of the window `viewer` (`value`, its `id` 0 when it names none) of a type the hub does not know: the
   * answer of a host that takes it, or null, and the hub reads it as one of its own.
   */
  windowCommand?(viewer: string, id: number, value: Record<string, unknown>): HubAnswer | null;
  /** The window `viewer`'s stream closed. */
  windowLeft?(viewer: string): void;
}

interface RunWindow<HostEvent extends { type: string }> {
  peer: HubPeer;
  sink: DesktopRunSink<DesktopRunEvent | HostEvent>;
  /**
   * The runs whose Hold failures it turned on, each with the Hold failures it set: the last window showing a run turns
   * it off as it stops showing it, unless someone set it since.
   */
  shows: Map<string, RunHoldFailures>;
}

/**
 * Whether the hub's message to a window goes on to its stream: the runs, what each code came to, the frames of the
 * stops (`frame`) and the lanes (`lane-frame`) it watches, the layers of those lanes it asked for (`lane-layer`), the
 * runs' attempts for their timeline (`attempt`) and what each lane costs (`cost`). A joined peer hears no `welcome`,
 * and its answers come back to the command that asked.
 */
function relayed(message: HubMessage): message is Extract<HubMessage, DesktopRunEvent> {
  return ['session', 'code', 'frame', 'lane-frame', 'lane-layer', 'attempt', 'cost'].includes(message.type);
}

/** The window streams of one hub. */
export class HubWindows<HostEvent extends { type: string } = never> implements RunWindows<HostEvent> {
  private readonly windows = new Map<string, RunWindow<HostEvent>>();

  constructor(private readonly options: HubWindowsOptions<HostEvent>) {}

  /** How many windows are open. */
  get size(): number {
    return this.windows.size;
  }

  /**
   * A window's stream opens, from a port the client forwards when `forwarded`. Null while the hub does not listen, or
   * past `MAX_WINDOWS`.
   */
  async openWindow(
    sink: DesktopRunSink<DesktopRunEvent | HostEvent>,
    forwarded = false,
  ): Promise<{ viewer: string; close(): void } | null> {
    const hub = this.options.hub();
    if (!hub || this.windows.size >= MAX_WINDOWS) return null;
    const viewer = randomBytes(16).toString('hex');
    const close = () => {
      this.closeWindow(viewer);
      sink.close();
    };
    const window: RunWindow<HostEvent> = {
      sink,
      shows: new Map(),
      peer: hub.join(
        {
          send: (message) => {
            // A stream that left as much unread as a WebSocket may is let go, as the hub lets that one go.
            if (sink.buffered() > MAX_HUB_BUFFERED) return close();
            if (!relayed(message)) return;
            this.options.relaying?.(viewer, message);
            sink.send(message);
          },
          ...(sink.image
            ? {
                image: (head: HubImageHead, data: Uint8Array) => {
                  if (sink.buffered() > MAX_HUB_BUFFERED) return close();
                  sink.image?.(head, data);
                },
              }
            : {}),
          buffered: () => sink.buffered(),
          close,
        },
        this.options.who,
        forwarded,
      ),
    };
    this.windows.set(viewer, window);
    sink.send({ type: 'hello', viewer });
    for (const kept of this.options.kept?.() ?? []) sink.send(kept);
    await window.peer.command({ type: 'subscribe', id: 1 });
    if (this.windows.get(viewer) === window) sink.send({ type: 'listed' });
    return { viewer, close: () => this.closeWindow(viewer) };
  }

  /**
   * A command of a window's, as the hub answers it, or `show`, `answer-ask`, or one the host answers
   * (`windowCommand`); null for a stream that is not open. Each field is checked as the hub checks a WebSocket's.
   */
  async command(body: unknown): Promise<HubAnswer | null> {
    const value = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    const window = isDesktopRunViewer(value.viewer) ? this.windows.get(value.viewer) : undefined;
    if (!window) return null;
    const { sessions } = this.options;
    const id = Number.isInteger(value.id) && (value.id as number) >= 1 ? (value.id as number) : 0;
    const answer = (ok: boolean, message: string): HubAnswer => ({ type: 'answer', id, ok, message });
    if (value.type === 'show') {
      if (!id) return answer(false, 'Not a command.');
      if (typeof value.ref !== 'string' || !REF.test(value.ref))
        return answer(false, 'The command needs the ref of a run.');
      if (typeof value.on !== 'boolean') return answer(false, 'on must be true or false.');
      if (isUnattendedRef(value.ref)) {
        return answer(true, 'Nobody attends a run of this kind: its failures go on at once, whoever watches it.');
      }
      // The window's Hold failures is the run's own: another window, Piwi Picker or an agent may change it after.
      if (value.on) {
        sessions.hold({ ref: value.ref, on: true }, 'person');
        window.shows.set(value.ref, sessions.holdOf(value.ref));
      } else {
        this.stopShowing(window, value.ref);
      }
      return answer(
        true,
        value.on
          ? 'A failure no pause bar shows waits for an answer in this run while the window shows it.'
          : 'A failure of this run no pause bar shows goes on at once.',
      );
    }
    if (value.type === 'answer-ask') {
      if (!id || typeof value.ref !== 'string' || !REF.test(value.ref) || typeof value.ask !== 'string') {
        return answer(false, 'The command needs the ref of a run and the ask it answers.');
      }
      const said = sessions.answerAsk({ ref: value.ref, id: value.ask, answer: 'not-now' });
      return answer(said.ok, said.message);
    }
    const own = this.options.windowCommand?.(value.viewer as string, id, value);
    if (own) return own;
    const parsed = parseHubCommand(JSON.stringify(value));
    if (!parsed) return answer(false, 'Not a command.');
    return window.peer.command(parsed);
  }

  /** Sends every open window `event`. */
  sendAll(event: DesktopRunEvent | HostEvent): void {
    for (const window of this.windows.values()) window.sink.send(event);
  }

  /** Sends the window `viewer` `event`; nothing once its stream closed. */
  sendTo(viewer: string, event: DesktopRunEvent | HostEvent): void {
    this.windows.get(viewer)?.sink.send(event);
  }

  /** The host stops: every window's stream closes. */
  close(): void {
    for (const window of this.windows.values()) window.sink.close();
    this.windows.clear();
  }

  private closeWindow(viewer: string): void {
    const window = this.windows.get(viewer);
    if (!window) return;
    this.windows.delete(viewer);
    this.options.windowLeft?.(viewer);
    window.peer.leave();
    for (const ref of [...window.shows.keys()]) this.stopShowing(window, ref);
  }

  /**
   * The window shows the run no more: the last window showing it turns its Hold failures off, unless someone set it
   * since the window did.
   */
  private stopShowing(window: RunWindow<HostEvent>, ref: string): void {
    const set = window.shows.get(ref);
    if (!set) return;
    window.shows.delete(ref);
    if ([...this.windows.values()].some((other) => other.shows.has(ref))) return;
    const { sessions } = this.options;
    if (sessions.holdOf(ref) === set) sessions.hold({ ref, on: false }, 'person');
  }
}
