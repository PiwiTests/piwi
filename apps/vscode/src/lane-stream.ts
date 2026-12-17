/**
 * The worker panel's lane stream (`piwi/laneStream`): the frames of the lane it watches, as the JPEG's bytes, read from
 * the editor service's hub on the machine both run on, in place of `piwi/laneFrame`'s base64. The token goes only to
 * the loopback address the service gave (`isLaneStreamUrl`); each record and line is read field by field
 * (`readLaneStreamFrame`, `readLaneStreamLine`), and anything else ends the stream. Uses no VS Code API.
 */
import * as http from 'node:http';
import { runChannelReader } from '@piwitests/core/run-channel';
import type { LaneFrame } from '@piwitests/editor/protocol';
import { isLaneStreamUrl, readLaneStreamFrame, readLaneStreamLine, type StreamedLaneFrame } from './run-control';

export interface LaneStreamReader {
  /** The stream ends: nothing more is read, and `ended` is not called. */
  close(): void;
}

/**
 * Reads the lane stream at `url` with `token`: each frame to `frame`, until it ends, fails or brings something that is
 * not a frame, which `ended` says once. Null for an address that is not the service's lane stream.
 */
export function readLaneStream(
  url: string,
  token: string,
  frame: (frame: StreamedLaneFrame | Extract<LaneFrame, { refused: string }>) => void,
  ended: () => void,
): LaneStreamReader | null {
  if (!isLaneStreamUrl(url)) return null;
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    request.destroy();
    ended();
  };
  const take = runChannelReader(
    (line) => {
      if (done) return;
      const read = readLaneStreamLine(line);
      if (read) frame(read);
      else end();
    },
    (header, data) => {
      if (done) return;
      const read = readLaneStreamFrame(header, data);
      if (read) frame(read);
      else end();
    },
    end,
  );
  const request = http.get(url, { headers: { Authorization: `Bearer ${token}` } }, (res) => {
    if (res.statusCode !== 200) {
      res.resume();
      return end();
    }
    res.on('data', (chunk: Buffer) => {
      if (!done) take(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.length));
    });
    res.on('end', end);
    res.on('error', end);
  });
  request.on('error', end);
  return {
    close() {
      done = true;
      request.destroy();
    },
  };
}
