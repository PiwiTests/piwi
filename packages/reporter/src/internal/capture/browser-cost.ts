import type { Browser } from '@playwright/test';
import { MAX_BROWSER_SERVER } from '@piwitests/core/run-channel';
import { internalCall, internalCallWithin } from './quiet-capture.js';
import { runChannelOpen, tellHub } from './run-channel.js';

/**
 * What a worker's Chromium costs when the worker connects to it rather than launches it: a browser server on this
 * machine (`connectOptions` to a loopback address, Playwright's `run-server` or a container's published port), whose
 * processes are outside the worker's process tree, which the run's `run-cost` counts. While the worker's run
 * connection is open, its processes' CPU is read once a second through a browser session of the worker's
 * (`SystemInfo.getProcessInfo`) and told to the hub (`browser-cost`), which adds it to the lane's cost. Memory is not
 * read: the protocol gives none per process.
 */

/** How often the browser's processes are read. */
const READ_MS = 1000;
/** The longest a reading may take before it is skipped. */
const READ_TIMEOUT_MS = 2000;

interface ProcessInfo {
  type: string;
  id: number;
  cpuTime: number;
}

interface BrowserSession {
  send(method: 'SystemInfo.getProcessInfo', params?: object, options?: { timeout: number }): Promise<unknown>;
  detach(): Promise<void>;
}

/** The connect options Playwright's `connectOptions` fixture gives, as far as they are read here. */
export interface ConnectOptionsLike {
  wsEndpoint?: unknown;
}

/** The `host:port` of a WebSocket endpoint on this machine (loopback); null for any other address. */
export function loopbackServer(wsEndpoint: unknown): string | null {
  if (typeof wsEndpoint !== 'string') return null;
  let url: URL;
  try {
    url = new URL(wsEndpoint);
  } catch {
    return null;
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') return null;
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = host === 'localhost' || host === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!loopback) return null;
  const server = `${url.hostname}:${url.port || (url.protocol === 'wss:' ? '443' : '80')}`;
  return server.length <= MAX_BROWSER_SERVER ? server : null;
}

/** The browser process and the CPU time of all its processes, in seconds, from one reading; null when unreadable. */
export function readProcesses(answer: unknown): { pid: number; cpuSeconds: number } | null {
  const list = (answer as { processInfo?: unknown } | null)?.processInfo;
  if (!Array.isArray(list)) return null;
  let pid: number | null = null;
  let cpuSeconds = 0;
  for (const entry of list as ProcessInfo[]) {
    if (!entry || typeof entry.cpuTime !== 'number' || !Number.isFinite(entry.cpuTime) || entry.cpuTime < 0) continue;
    cpuSeconds += entry.cpuTime;
    if (entry.type === 'browser' && Number.isInteger(entry.id) && entry.id >= 0) pid = entry.id;
  }
  return pid === null ? null : { pid, cpuSeconds };
}

/**
 * Follow the cost of `browser`, read only while the worker's run connection is open, when it is a Chromium the worker
 * reached through `connectOptions` on this machine; returns what stops following, a no-op when it does not follow.
 */
export function followBrowserCost(
  browser: Browser,
  browserName: string | undefined,
  connectOptions: ConnectOptionsLike | undefined,
  now: () => number = Date.now,
): () => void {
  const found = loopbackServer(connectOptions?.wsEndpoint);
  if (browserName !== 'chromium' || !found) return () => undefined;
  const server = found;
  let stopped = false;
  let session: Promise<BrowserSession | null> | null = null;
  let last: { pid: number; cpuSeconds: number; at: number } | null = null;
  let reading = false;

  async function read(): Promise<void> {
    if (reading || stopped || !browser.isConnected() || !runChannelOpen()) return;
    reading = true;
    try {
      session ??= internalCallWithin(browser, READ_TIMEOUT_MS, () =>
        (browser as unknown as { newBrowserCDPSession(): Promise<BrowserSession> }).newBrowserCDPSession(),
      ).catch(() => null);
      const open = await session;
      if (!open || stopped) return;
      const read = readProcesses(
        await internalCallWithin(browser, READ_TIMEOUT_MS, (options) =>
          open.send('SystemInfo.getProcessInfo', {}, options),
        ),
      );
      if (!read) return;
      const at = now();
      const before = last;
      last = { ...read, at };
      if (!before || before.pid !== read.pid || at <= before.at) return;
      const cpu = Math.max(0, read.cpuSeconds - before.cpuSeconds) / ((at - before.at) / 1000);
      tellHub({ type: 'browser-cost', server, pid: read.pid, cpu: Math.min(4096, Math.round(cpu * 100) / 100) });
    } catch {
      // A reading that failed is skipped; the next one counts from the last that read.
    } finally {
      reading = false;
    }
  }

  const timer = setInterval(() => void read(), READ_MS);
  timer.unref?.();
  void read();
  return () => {
    stopped = true;
    clearInterval(timer);
    void session?.then((open) => open && internalCall(browser, () => open.detach())).catch(() => undefined);
  };
}
