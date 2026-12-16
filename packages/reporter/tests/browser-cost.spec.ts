import { describe, expect, it } from 'vitest';
import { loopbackServer, readProcesses } from '../src/internal/capture/browser-cost.js';

/**
 * What the worker reads of a Chromium it connects to: whether its browser server is on this machine, and the browser
 * process and CPU time of its processes from one `SystemInfo.getProcessInfo` answer.
 */

describe('loopbackServer', () => {
  it('names a server on this machine by host and port', () => {
    expect(loopbackServer('ws://localhost:3000/abc')).toBe('localhost:3000');
    expect(loopbackServer('ws://127.0.0.1:41000/')).toBe('127.0.0.1:41000');
    expect(loopbackServer('ws://[::1]:9222/devtools')).toBe('[::1]:9222');
    expect(loopbackServer('wss://LOCALHOST/x?token=secret')).toBe('localhost:443');
  });

  it('names no server elsewhere, nor an address it cannot read', () => {
    expect(loopbackServer('ws://browsers.example.com:3000/')).toBeNull();
    expect(loopbackServer('ws://10.0.0.5:3000/')).toBeNull();
    expect(loopbackServer('http://localhost:3000/')).toBeNull();
    expect(loopbackServer('not a url')).toBeNull();
    expect(loopbackServer(undefined)).toBeNull();
  });
});

describe('readProcesses', () => {
  it('adds up every process’s CPU time and names the browser process', () => {
    const answer = {
      processInfo: [
        { type: 'browser', id: 603, cpuTime: 0.13 },
        { type: 'renderer', id: 657, cpuTime: 0.04 },
        { type: 'GPU', id: 624, cpuTime: 0.03 },
      ],
    };
    const read = readProcesses(answer);
    expect(read?.pid).toBe(603);
    expect(read?.cpuSeconds).toBeCloseTo(0.2);
  });

  it('reads nothing without a browser process or a list, and skips an entry it cannot read', () => {
    expect(readProcesses({ processInfo: [{ type: 'renderer', id: 1, cpuTime: 1 }] })).toBeNull();
    expect(readProcesses({})).toBeNull();
    expect(readProcesses(null)).toBeNull();
    expect(
      readProcesses({ processInfo: [{ type: 'browser', id: 2, cpuTime: 1 }, null, { type: 'GPU', cpuTime: -1 }] }),
    ).toEqual({ pid: 2, cpuSeconds: 1 });
  });
});
