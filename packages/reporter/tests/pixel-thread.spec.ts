import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import { jpegCodec } from '../src/internal/capture/live-mask.js';
import {
  PixelThread,
  pixelKit,
  threadOptions,
  threadSource,
  type PixelJob,
} from '../src/internal/capture/pixel-thread.js';
import { resolvePlaywrightPackageJson } from '../src/internal/capture/quiet-capture.js';
import { jpegBand } from './_helpers.js';

/**
 * The live view's pixel work on a thread of the worker process: a frame's boxes painted over, and an image scaled
 * down, by the thread as by the calling thread, which takes the work when the thread stops; the test's thread is not
 * held while the thread paints; the thread stops when it has no job and starts again on the next, after a failure too;
 * the built package's thread code paints, with no environment of the worker's.
 */

const jpeg = jpegCodec()!;
const playwright = resolvePlaywrightPackageJson()!;
const gray = (mean: number[]) => mean.every((channel) => Math.abs(channel - 96) < 16);
const green = (mean: number[]) => mean[1]! > 150 && mean[0]! < 60;

/** A green frame of `width` by `height`. */
function frame(width: number, height: number): Buffer {
  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i + 1] = 200;
    data[i + 3] = 255;
  }
  return jpeg.encode({ width, height, data }, 90).data;
}

const paint = (data: Buffer, size = { width: 400, height: 300 }): Extract<PixelJob, { kind: 'paint' }> => ({
  kind: 'paint',
  data,
  frameWidth: 400,
  frameHeight: 300,
  boxes: [{ x: 100, y: 100, width: 100, height: 50 }],
  size,
  quality: 80,
});

let thread: PixelThread | null = null;
afterEach(() => {
  thread?.close();
  thread = null;
});

// Each case encodes and decodes JPEG images in JavaScript, on a thread that may start cold.
describe('the pixel thread', { timeout: 20_000 }, () => {
  it('paints a frame’s boxes over as the calling thread does, and scales it to the size asked', async () => {
    thread = new PixelThread(playwright, jpeg);
    const shot = frame(400, 300);
    const painted = await thread.run(paint(shot));
    expect(gray(jpegBand(painted, 300, 110, 140, 110, 190).mean)).toBe(true);
    expect(green(jpegBand(painted, 300, 200, 290).mean)).toBe(true);
    const here = Buffer.from(pixelKit(jpeg).run(paint(shot)));
    expect(jpeg.decode(painted, { useTArray: true, formatAsRGBA: true }).data).toEqual(
      jpeg.decode(here, { useTArray: true, formatAsRGBA: true }).data,
    );
    const small = jpeg.decode(await thread.run(paint(shot, { width: 200, height: 150 })), {
      useTArray: true,
      formatAsRGBA: true,
    });
    expect([small.width, small.height]).toEqual([200, 150]);
    const shrunk = await thread.run({ kind: 'shrink', data: shot, width: 100, height: 75, quality: 80 });
    expect(jpeg.decode(shrunk, { useTArray: true, formatAsRGBA: true }).width).toBe(100);
  });

  it('leaves the test’s thread free while it paints a large frame', async () => {
    thread = new PixelThread(playwright, jpeg);
    await thread.run(paint(frame(400, 300)));
    const big = frame(1600, 1000);
    let ticks = 0;
    const ticking = setInterval(() => ticks++, 5);
    try {
      await Promise.all([1, 2, 3].map(() => thread!.run({ ...paint(big), frameWidth: 1600, frameHeight: 1000 })));
    } finally {
      clearInterval(ticking);
    }
    expect(ticks).toBeGreaterThan(5);
  });

  it('paints on the calling thread once the thread stopped, and the job it held fails', async () => {
    thread = new PixelThread(playwright, jpeg);
    const shot = frame(400, 300);
    await thread.run(paint(shot));
    const held = thread.run(paint(shot));
    thread.close();
    await expect(held).rejects.toThrow('closed');
    const painted = await thread.run(paint(shot));
    expect(gray(jpegBand(painted, 300, 110, 140, 110, 190).mean)).toBe(true);
  });

  it('stops when it has no job for a while, and starts again on the next', async () => {
    thread = new PixelThread(playwright, jpeg, { idleMs: 200, jobMs: 10_000 });
    await thread.run(paint(frame(400, 300)));
    expect(thread.running).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(thread.running).toBe(false);
    await thread.run(paint(frame(400, 300)));
    expect(thread.running).toBe(true);
  });

  it('starts again on a later job after it failed, and after its third failure leaves the work to the calling thread', async () => {
    const lost = new PixelThread('/no/such/playwright/package.json', jpeg);
    thread = lost;
    for (let i = 0; i < 3; i++) await expect(lost.run(paint(frame(400, 300)))).rejects.toThrow();
    const painted = await lost.run(paint(frame(400, 300)));
    expect(lost.running).toBe(false);
    expect(gray(jpegBand(painted, 300, 110, 140, 110, 190).mean)).toBe(true);
  });

  it('runs the built package’s thread code, with none of the worker’s environment', async () => {
    const built = readFileSync(
      path.join(import.meta.dirname, '..', 'dist', 'internal', 'capture', 'capture-fixtures.js'),
      'utf8',
    );
    const at = built.indexOf('function pixelKit(');
    expect(at).toBeGreaterThan(-1);
    let depth = 0;
    let end = built.indexOf('{', at);
    for (; end < built.length; end++) {
      if (built[end] === '{') depth++;
      else if (built[end] === '}' && --depth === 0) break;
    }
    const source = `${threadSource(built.slice(at, end + 1))}
parentPort.postMessage({ env: Object.keys(process.env).length });`;
    process.env.PIWI_PIXEL_THREAD_PROBE = '1';
    const worker = new Worker(source, threadOptions(playwright));
    try {
      const answers: unknown[] = [];
      const answered = new Promise<void>((resolve, reject) => {
        worker.on('message', (answer) => {
          answers.push(answer);
          if (answers.length === 2) resolve();
        });
        worker.on('error', reject);
      });
      const shot = frame(400, 300);
      worker.postMessage({ id: 1, job: { ...paint(shot), data: Uint8Array.from(shot) } });
      await answered;
      expect(answers).toContainEqual({ env: 0 });
      const painted = answers.find((answer) => (answer as { id?: number }).id === 1) as { data: Uint8Array };
      expect(gray(jpegBand(Buffer.from(painted.data), 300, 110, 140, 110, 190).mean)).toBe(true);
    } finally {
      delete process.env.PIWI_PIXEL_THREAD_PROBE;
      await worker.terminate();
    }
  });
});
