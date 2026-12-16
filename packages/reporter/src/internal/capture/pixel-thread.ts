import { Worker, type WorkerOptions } from 'node:worker_threads';

/**
 * The pixel work of the live view's images, on a thread of the worker process, off the test's: an image's secret
 * fields painted over (`paint`) and an image scaled down (`shrink`), each a JPEG decoded, changed and encoded again with
 * the `jpeg-js` Playwright bundles. The image never leaves the worker process: the thread is one of its own, and it
 * answers with the image it made. The thread starts with no environment and no Node options of the worker's, so none of
 * the suite's preloads (`NODE_OPTIONS`, `--require`) runs again in it; it stops after `IDLE_MS` without a job, and a job
 * it has not answered within `JOB_MS` stops it. Where it cannot start, the work runs on the calling thread, as the same
 * code (`pixelKit`), so an image is painted the same either way; it is started again on a later job after it failed,
 * `MAX_FAILURES` times in all.
 */

/** How long the thread may go without a job before it stops, in milliseconds. */
const IDLE_MS = 30_000;
/** How long a job may take before the thread is stopped and the job fails, in milliseconds. */
const JOB_MS = 10_000;
/** How many times the thread may fail to start, stop on an error or miss a job's deadline before it is not started again. */
const MAX_FAILURES = 3;

/** A box of an image's viewport, in CSS pixels. */
export interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

type Image = { width: number; height: number; data: Uint8Array };
export type JpegJs = {
  decode(data: Uint8Array, options: { useTArray: true; formatAsRGBA: true }): Image;
  encode(image: Image, quality: number): { data: Buffer };
};

/** A job of the thread: paint boxes over an image of a `frameWidth` by `frameHeight` viewport, or scale one down. */
export type PixelJob =
  | {
      kind: 'paint';
      data: Uint8Array;
      frameWidth: number;
      frameHeight: number;
      boxes: PixelBox[];
      size: { width: number; height: number };
      quality: number;
    }
  | { kind: 'shrink'; data: Uint8Array; width: number; height: number; quality: number };

/**
 * The pixel work, given a `jpeg-js`. It holds every name it uses, since the thread runs its source as it is
 * (`Function.prototype.toString`): nothing of this module is in scope there.
 */
export function pixelKit(jpeg: JpegJs): { run(job: PixelJob): Uint8Array } {
  /** How far a mask reaches past its element's box, in CSS pixels. */
  const PAD = 2;
  /** The mask's color, in RGB. */
  const MASK = [96, 96, 96];

  /** `image` scaled down to `width` by `height`, each pixel the mean of those it covers. */
  function shrink(image: Image, width: number, height: number): Image {
    const data = new Uint8Array(width * height * 4);
    const sx = image.width / width;
    const sy = image.height / height;
    for (let y = 0; y < height; y++) {
      const y0 = Math.floor(y * sy);
      const y1 = Math.max(y0 + 1, Math.min(image.height, Math.floor((y + 1) * sy)));
      for (let x = 0; x < width; x++) {
        const x0 = Math.floor(x * sx);
        const x1 = Math.max(x0 + 1, Math.min(image.width, Math.floor((x + 1) * sx)));
        let r = 0;
        let g = 0;
        let b = 0;
        for (let yy = y0; yy < y1; yy++) {
          for (let xx = x0; xx < x1; xx++) {
            const i = (yy * image.width + xx) * 4;
            r += image.data[i]!;
            g += image.data[i + 1]!;
            b += image.data[i + 2]!;
          }
        }
        const n = (y1 - y0) * (x1 - x0);
        const o = (y * width + x) * 4;
        data[o] = r / n;
        data[o + 1] = g / n;
        data[o + 2] = b / n;
        data[o + 3] = 255;
      }
    }
    return { width, height, data };
  }

  return {
    run(job) {
      const image = jpeg.decode(job.data, { useTArray: true, formatAsRGBA: true });
      if (job.kind === 'shrink') return jpeg.encode(shrink(image, job.width, job.height), job.quality).data;
      const sx = image.width / job.frameWidth;
      const sy = image.height / job.frameHeight;
      for (const box of job.boxes) {
        const x0 = Math.max(0, Math.floor((box.x - PAD) * sx));
        const y0 = Math.max(0, Math.floor((box.y - PAD) * sy));
        const x1 = Math.min(image.width, Math.ceil((box.x + box.width + PAD) * sx));
        const y1 = Math.min(image.height, Math.ceil((box.y + box.height + PAD) * sy));
        for (let y = y0; y < y1; y++) {
          for (let x = x0; x < x1; x++) {
            const i = (y * image.width + x) * 4;
            image.data[i] = MASK[0]!;
            image.data[i + 1] = MASK[1]!;
            image.data[i + 2] = MASK[2]!;
            image.data[i + 3] = 255;
          }
        }
      }
      const fits = image.width <= job.size.width && image.height <= job.size.height;
      return jpeg.encode(fits ? image : shrink(image, job.size.width, job.size.height), job.quality).data;
    },
  };
}

/**
 * The thread's script: the pixel work of `kitSource` (`pixelKit`'s source) with the `jpeg-js` of the Playwright at
 * `workerData.playwright`, a job a message.
 */
export function threadSource(kitSource: string = pixelKit.toString()): string {
  return `
// A build that keeps function names calls \`__name\` in the source of \`pixelKit\`: it names nothing here.
const __name = (fn) => fn;
const { parentPort, workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const jpeg = createRequire(workerData.playwright)('playwright-core/lib/utilsBundle').jpegjs;
const kit = (${kitSource})(jpeg);
parentPort.on('message', ({ id, job }) => {
  try {
    parentPort.postMessage({ id, data: kit.run(job) });
  } catch (error) {
    parentPort.postMessage({ id, error: String(error && error.message || error) });
  }
});
`;
}

/**
 * How the thread starts: its script as source, Playwright's path its data, and none of the worker's environment, Node
 * options nor output.
 */
export function threadOptions(playwright: string): WorkerOptions {
  return { eval: true, workerData: { playwright }, env: {}, execArgv: [], stdout: true, stderr: true };
}

/** A job the thread has, and how to answer it. */
interface Pending {
  resolve(data: Buffer): void;
  reject(error: Error): void;
}

/** One pixel thread for the worker process, started on a job and stopped once it has none for a while. */
export class PixelThread {
  private worker: Worker | null = null;
  /** How many times the thread failed: past `MAX_FAILURES`, the work runs on the calling thread. */
  private failures = 0;
  private closed = false;
  private kit: { run(job: PixelJob): Uint8Array } | null = null;
  private next = 0;
  private readonly pending = new Map<number, Pending>();
  private idle: ReturnType<typeof setTimeout> | null = null;
  private deadline: ReturnType<typeof setTimeout> | null = null;

  /** `playwright` is the path of Playwright's `package.json`, whose `jpeg-js` both threads use. */
  constructor(
    private readonly playwright: string,
    private readonly jpeg: JpegJs,
    private readonly times: { idleMs: number; jobMs: number } = { idleMs: IDLE_MS, jobMs: JOB_MS },
  ) {}

  /** Whether a thread runs the jobs now. */
  get running(): boolean {
    return this.worker !== null;
  }

  /** The image `job` makes, from the thread, else from the calling thread. */
  run(job: PixelJob): Promise<Buffer> {
    const worker = this.started();
    if (!worker) return this.here(job);
    const id = ++this.next;
    return new Promise<Buffer>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.busy(worker);
      // A copy of the bytes: a pooled `Buffer` shares its memory with others.
      const data = Uint8Array.from(job.data);
      worker.postMessage({ id, job: { ...job, data } }, [data.buffer]);
    });
  }

  /** Stop the thread, for good: the work runs on the calling thread from now on. */
  close(): void {
    this.closed = true;
    this.stop(new Error('The pixel thread was closed.'));
  }

  private here(job: PixelJob): Promise<Buffer> {
    try {
      this.kit ??= pixelKit(this.jpeg);
      const data = this.kit.run(job);
      return Promise.resolve(Buffer.from(data.buffer, data.byteOffset, data.byteLength));
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  /** The thread has a job: it holds the worker process, and its latest job's deadline runs. */
  private busy(worker: Worker): void {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    worker.ref();
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = setTimeout(
      () => this.failed(new Error('The pixel thread did not answer in time.')),
      this.times.jobMs,
    );
    this.deadline.unref?.();
  }

  /** The thread has no job: it lets the worker process go, and stops after `IDLE_MS`. */
  private rested(worker: Worker): void {
    worker.unref();
    if (this.deadline) clearTimeout(this.deadline);
    this.deadline = null;
    this.idle = setTimeout(() => this.stop(null), this.times.idleMs);
    this.idle.unref?.();
  }

  private started(): Worker | null {
    if (this.worker || this.closed || this.failures >= MAX_FAILURES) return this.worker;
    try {
      const worker = new Worker(threadSource(), threadOptions(this.playwright));
      worker.unref();
      worker.on('message', (answer: { id: number; data?: Uint8Array; error?: string }) => {
        const job = this.pending.get(answer.id);
        if (!job) return;
        this.pending.delete(answer.id);
        if (this.pending.size) this.busy(worker);
        else this.rested(worker);
        if (answer.data) job.resolve(Buffer.from(answer.data.buffer, answer.data.byteOffset, answer.data.byteLength));
        else job.reject(new Error(answer.error ?? 'The pixel thread gave no image.'));
      });
      const lost = (error: Error): void => {
        if (this.worker === worker) this.failed(error);
      };
      worker.on('error', lost);
      worker.on('messageerror', lost);
      worker.on('exit', (code) => lost(new Error(`The pixel thread stopped (${code}).`)));
      this.worker = worker;
    } catch {
      this.failures++;
    }
    return this.worker;
  }

  /** The thread failed: it stops, its jobs fail, and a later job starts it again while it has failed few times. */
  private failed(error: Error): void {
    this.failures++;
    this.stop(error);
  }

  /** Stop the thread; its jobs fail with `error`, or none waits when it stops for want of one. */
  private stop(error: Error | null): void {
    const worker = this.worker;
    this.worker = null;
    if (this.idle) clearTimeout(this.idle);
    if (this.deadline) clearTimeout(this.deadline);
    this.idle = null;
    this.deadline = null;
    void worker?.terminate();
    const jobs = [...this.pending.values()];
    this.pending.clear();
    for (const job of jobs) job.reject(error ?? new Error('The pixel thread stopped.'));
  }
}
