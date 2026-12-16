/**
 * The client's lane stream: the frames of the lane the editor's worker panel watches (`ClientLaneView`), as bytes, on
 * the hub's port beside the language server's own connection, which carries them in base64 (`piwi/laneFrame`) while no
 * stream is open. The client asks for it with `piwi/laneStream` and reads it from the machine the service runs on,
 * never from a page: the hub's `Host` check comes first, then a request that names an `Origin` is refused, and the
 * token `piwi/laneStream` gave last is needed as `Authorization: Bearer`, compared in constant time. One stream at a
 * time: a new token closes the stream of the last one. It is framed as the Runs window's stream is
 * (`@piwitests/core/run-channel`): a frame is a run record of its `piwi/laneFrame` message without `data` and the
 * JPEG's bytes (`encodeRecord`), a frame that says why none comes a line of JSON, and a blank line every `HEARTBEAT_MS`.
 */
import { encodeRecord } from '@piwitests/core/run-channel';
import { randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { headersOf } from './host-guard';
import type { LaneFrame } from './protocol';
import { sameToken } from './recorder/handoff';
import { pathnameOf } from './run-target-routes';
import { frameBytes, frameText, type FrameData } from './run-sessions';

/** Where the hub serves the client's lane stream. */
export const LANE_STREAM_PATH = '/api/lane-stream';

/** Every how many milliseconds an open stream gets a blank line, so a gone client is noticed. */
const HEARTBEAT_MS = 15_000;

/** The longest a frame waits for the client to read the one before before the stream is cut. */
const DRAIN_MS = 5000;

/** A frame of the lane the client watches, its JPEG as the run sessions hold it: bytes or base64. */
export type ClientLaneFrame = Omit<Extract<LaneFrame, { data: string }>, 'data'> & { data: FrameData };

/** A frame the client's lane view sends: one with its JPEG, or why none comes. */
export type LaneViewFrameOut = ClientLaneFrame | Extract<LaneFrame, { refused: string }>;

/** The `piwi/laneFrame` message of a frame, its JPEG in base64. */
export function laneFrameMessage(frame: LaneViewFrameOut): LaneFrame {
  return 'refused' in frame ? frame : { ...frame, data: frameText(frame.data) };
}

/** What the stream writes of a frame: a run record of its message and its JPEG's bytes, or a line of JSON. */
export function laneStreamChunk(frame: LaneViewFrameOut): Uint8Array | string {
  if ('refused' in frame) return `${JSON.stringify({ type: 'lane-frame', ...frame })}\n`;
  const { data, ...message } = frame;
  return encodeRecord({ type: 'lane-frame', ...message }, frameBytes(data));
}

/** The client's one lane stream, and the token that opens it. */
export class LaneStream {
  private token: string | null = null;
  private res: ServerResponse | null = null;
  private heartbeat: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly heartbeatMs = HEARTBEAT_MS,
    private readonly drainMs = DRAIN_MS,
  ) {}

  /** A new token for the stream: the stream of the last one closes. */
  grant(): string {
    this.close();
    this.token = randomBytes(24).toString('base64url');
    return this.token;
  }

  /** Whether a stream is open. */
  get open(): boolean {
    return this.res !== null;
  }

  /**
   * Writes a frame to the open stream: settled once the stream took it, rejected when no stream is open, the stream
   * went, or the client left the frame before unread for `drainMs`, which cuts it.
   */
  send(frame: LaneViewFrameOut): Promise<void> {
    const res = this.res;
    if (!res) return Promise.reject(new Error('No lane stream is open.'));
    if (res.write(laneStreamChunk(frame))) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        res.off('drain', drained);
        res.off('close', gone);
        if (ok) resolve();
        else reject(new Error('The lane stream went.'));
      };
      const drained = () => done(true);
      const gone = () => done(false);
      const timer = setTimeout(() => {
        if (this.res === res) this.res = null;
        res.destroy();
        done(false);
      }, this.drainMs);
      res.once('drain', drained);
      res.once('close', gone);
    });
  }

  /** Answers a request of the stream on the hub's port; false, having written nothing, for any other. */
  serve(req: IncomingMessage, res: ServerResponse): boolean {
    if (req.method !== 'GET' || pathnameOf((req.url ?? '/').split('?')[0]!) !== LANE_STREAM_PATH) return false;
    req.resume();
    const headers = headersOf(req.headers);
    if (headers.origin !== undefined) return refuse(res, 403, 'The editor alone reads its lane stream');
    const presented = headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();
    if (!this.token || !presented || !sameToken(presented, this.token)) {
      return refuse(res, 401, 'The lane stream’s token is required');
    }
    this.close();
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    this.res = res;
    const heartbeat = setInterval(() => res.write('\n'), this.heartbeatMs);
    heartbeat.unref?.();
    this.heartbeat = heartbeat;
    const leave = () => {
      clearInterval(heartbeat);
      if (this.res !== res) return;
      this.res = null;
      this.heartbeat = null;
    };
    res.on('close', leave);
    res.on('error', leave);
    return true;
  }

  /** The open stream closes. */
  close(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    const res = this.res;
    this.res = null;
    res?.end();
  }
}

function refuse(res: ServerResponse, status: number, message: string): true {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify({ message }));
  return true;
}
