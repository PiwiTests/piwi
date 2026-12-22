import * as http from 'node:http';
import { createRequire } from 'node:module';
import * as net from 'node:net';
import { detectCi } from '../src/internal/support/ci.js';
import { playwrightVersionAtLeast } from '../src/internal/support/playwright-version.js';
import { dashboardWireHeader, WIRE_HEADER } from '@piwitests/core/wire-version';

export interface RecordedReq {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
  /** The body's bytes, as they came. */
  bytes: Buffer;
  raw: http.IncomingMessage;
}

export interface FakeServer {
  server: http.Server;
  url: string;
  requests: RecordedReq[];
  close: () => Promise<void>;
}

export type RouteHandler = (req: RecordedReq, res: http.ServerResponse) => void;

/**
 * Start a fake HTTP server that records every request. The `handler` is called
 * for each request; route on `req.url`. Use `jsonRes` to write JSON responses.
 */
export function startServer(handler: RouteHandler): Promise<FakeServer> {
  const requests: RecordedReq[] = [];
  const server = http.createServer((req, res) => {
    // A fake dashboard answers as one of this wire version does.
    res.setHeader(WIRE_HEADER, dashboardWireHeader());
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const bytes = Buffer.concat(chunks);
      const rec: RecordedReq = {
        method: req.method ?? 'GET',
        url: req.url ?? '/',
        headers: req.headers,
        body: bytes.toString('utf8'),
        bytes,
        raw: req,
      };
      requests.push(rec);
      handler(rec, res);
    });
  });
  return new Promise<FakeServer>((resolve, reject) => {
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') return reject(new Error('no addr'));
      resolve({
        server,
        url: `http://127.0.0.1:${addr.port}`,
        requests,
        close: () =>
          new Promise<void>((r) => {
            server.close(() => r());
          }),
      });
    });
  });
}

/** The ports the tests that start their own servers on fixed ports may use. */
const TEST_PORTS = { first: 5320, last: 5329 };

/** The ports `closedPortUrl` picks from: below every range a system takes a free port from. */
const CLOSED_PORTS = { first: 20_000, count: 10_000 };

/** An address nothing listens on, and that no server started on a free port takes meanwhile. */
export async function closedPortUrl(): Promise<string> {
  for (;;) {
    const port = CLOSED_PORTS.first + Math.floor(Math.random() * CLOSED_PORTS.count);
    const listener = net.createServer();
    const free = await new Promise<boolean>((resolve) => {
      listener.once('error', () => resolve(false));
      listener.listen(port, '127.0.0.1', () => listener.close(() => resolve(true)));
    });
    if (free) return `http://127.0.0.1:${port}`;
  }
}

/**
 * Like `startServer`, listening on the first free port from 5320 to 5329, with
 * no connection kept alive. Its `close` also ends the connections still open,
 * an unanswered request included.
 */
export async function startServerOnTestPort(handler: RouteHandler): Promise<FakeServer> {
  for (let port = TEST_PORTS.first; port <= TEST_PORTS.last; port++) {
    const requests: RecordedReq[] = [];
    const server = http.createServer((req, res) => {
      // A fake dashboard answers as one of this wire version does.
      res.setHeader(WIRE_HEADER, dashboardWireHeader());
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        const bytes = Buffer.concat(chunks);
        const rec: RecordedReq = {
          method: req.method ?? 'GET',
          url: req.url ?? '/',
          headers: req.headers,
          body: bytes.toString('utf8'),
          bytes,
          raw: req,
        };
        requests.push(rec);
        // A port serves several tests in turn: no client may keep a connection to it.
        res.setHeader('Connection', 'close');
        handler(rec, res);
      });
    });
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolve());
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') continue;
      throw error;
    }
    return {
      server,
      url: `http://127.0.0.1:${port}`,
      requests,
      close: () =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    };
  }
  throw new Error(`no free port from ${TEST_PORTS.first} to ${TEST_PORTS.last}`);
}

export function jsonRes(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) });
  res.end(data);
}

export function textRes(res: http.ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'Content-Type': 'text/plain', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

export function urlsHit(server: FakeServer): string[] {
  return server.requests.map((r) => r.url);
}

// ── Minimal Playwright fakes ────────────────────────────────────────────────

/** A fake Playwright `Suite` with a `project()` and `allTests()`. */
export function fakeSuite(opts: { projectMetadata?: Record<string, unknown> } = {}): any {
  const project = {
    name: 'chromium',
    use: { browserName: 'chromium' },
    metadata: opts.projectMetadata,
  };
  const suite = {
    type: 'describe',
    title: '',
    parent: undefined,
    _parallelMode: 'default',
    _staticAnnotations: [],
    project: () => project,
    allTests: () => [],
  };
  return suite;
}

/** A fake Playwright `TestCase`. */
export function fakeTestCase(opts: {
  id?: string;
  title?: string;
  file?: string;
  line?: number;
  column?: number;
  parent?: any;
  annotations?: any[];
  expectedStatus?: string;
  repeatEachIndex?: number;
}): any {
  return {
    id: opts.id,
    repeatEachIndex: opts.repeatEachIndex ?? 0,
    title: opts.title ?? 'test',
    expectedStatus: opts.expectedStatus ?? 'passed',
    location: { file: opts.file ?? '/tmp/test.spec.ts', line: opts.line ?? 1, column: opts.column ?? 1 },
    parent: opts.parent ?? fakeSuite(),
    annotations: opts.annotations ?? [],
  };
}

/** A fake Playwright `TestResult`. */
export function fakeResult(opts: {
  status?: string;
  duration?: number;
  error?: Error | null;
  retry?: number;
  workerIndex?: number | null;
  parallelIndex?: number | null;
  startTime?: Date;
  attachments?: any[];
  steps?: any[];
}): any {
  return {
    status: opts.status ?? 'passed',
    duration: opts.duration ?? 10,
    error: opts.error ?? null,
    retry: opts.retry ?? 0,
    workerIndex: opts.workerIndex ?? 0,
    ...(opts.parallelIndex !== undefined ? { parallelIndex: opts.parallelIndex } : {}),
    startTime: opts.startTime ?? new Date('2024-01-01T00:00:00.000Z'),
    attachments: opts.attachments ?? [],
    steps: opts.steps ?? [],
  };
}

/** A fake Playwright `FullConfig`. */
export function fakeConfig(
  opts: {
    version?: string;
    shard?: any;
    workers?: number;
    projects?: any[];
    configFile?: string;
    rootDir?: string;
  } = {},
): any {
  return {
    configFile: opts.configFile,
    rootDir: opts.rootDir,
    version: opts.version ?? '1.50.0',
    shard: opts.shard ?? null,
    workers: opts.workers ?? 4,
    projects: opts.projects ?? [],
    metadata: undefined,
    globalTimeout: undefined,
    fullyParallel: false,
  };
}

/** The `@playwright/test` version the suite runs on. */
export const PLAYWRIGHT_VERSION: string = (
  createRequire(__filename)('@playwright/test/package.json') as { version: string }
).version;

/**
 * Whether the suite runs on Playwright `minimum` (`major.minor`) or later. A spec that needs a Playwright newer than
 * the reporter's floor (the lower bound of its peer range) skips itself below that version.
 */
export function playwrightAtLeast(minimum: string): boolean {
  return playwrightVersionAtLeast(PLAYWRIGHT_VERSION, minimum);
}

/**
 * Run as if on `platform` (`process.platform`) until the returned function puts the real one back. Node's own modules
 * keep the host's behavior: `path` its separators, `os.tmpdir()` and `os.homedir()` the host's variables.
 */
export function stubPlatform(platform: NodeJS.Platform): () => void {
  const real = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...real, value: platform });
  return () => Object.defineProperty(process, 'platform', real);
}

/**
 * Deletes from `env` every variable that makes `detectCi` see a CI job (`CI`, `GITHUB_ACTIONS`, `JENKINS_URL`…), so
 * a run started with it counts as local whatever CI runs the suite. Returns `env`.
 */
/** What `read` returns, or the error it throws: a setup's work that one test reads keeps its failure for that test. */
export function orError<T>(read: () => T): T | Error {
  try {
    return read();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

export function withoutCi(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  for (const name of Object.keys(env)) if (detectCi({ [name]: env[name] })) delete env[name];
  return env;
}

/**
 * The band of a JPEG image of a viewport `viewportHeight` CSS pixels high, from `top` to `bottom` in CSS pixels, across
 * its width or from `left` to `right`: its mean color, and how many of its pixels are violet (far more blue than
 * green), as the pause bar's Resume and border are. Decoded with the `jpeg-js` Playwright bundles.
 */
export function jpegBand(
  data: Buffer,
  viewportHeight: number,
  top: number,
  bottom: number,
  left = 0,
  right = Infinity,
): { mean: number[]; violet: number } {
  const playwright = createRequire(createRequire(__filename).resolve('playwright-core/package.json'));
  const { jpegjs } = playwright('playwright-core/lib/utilsBundle') as {
    jpegjs: {
      decode(
        data: Buffer,
        options: { useTArray: true; formatAsRGBA: true },
      ): { width: number; height: number; data: Uint8Array };
    };
  };
  const image = jpegjs.decode(data, { useTArray: true, formatAsRGBA: true });
  const scale = image.height / viewportHeight;
  const sum = [0, 0, 0];
  let violet = 0;
  let count = 0;
  for (let y = Math.ceil(top * scale); y < Math.floor(bottom * scale); y++) {
    for (let x = Math.ceil(left * scale); x < Math.min(image.width, Math.floor(right * scale)); x++) {
      const i = (y * image.width + x) * 4;
      const [r, g, b] = [image.data[i]!, image.data[i + 1]!, image.data[i + 2]!];
      sum[0] += r;
      sum[1] += g;
      sum[2] += b;
      if (b - g > 80) violet++;
      count++;
    }
  }
  return { mean: sum.map((total) => total / count), violet };
}
