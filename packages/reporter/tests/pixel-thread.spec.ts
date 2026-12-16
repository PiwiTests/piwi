import { afterEach, describe, expect, it } from 'vitest';
import { jpegCodec } from '../src/internal/capture/live-mask.js';
import { PixelThread, pixelKit, type PixelJob } from '../src/internal/capture/pixel-thread.js';
import { resolvePlaywrightPackageJson } from '../src/internal/capture/quiet-capture.js';
import { jpegBand } from './_helpers.js';

/**
 * The live view's pixel work on a thread of the worker process: a frame's boxes painted over, and an image scaled
 * down, by the thread as by the calling thread, which takes the work when the thread stops; the test's thread is not
 * held while the thread paints.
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

describe('the pixel thread', () => {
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

  it('fails the job it holds when it cannot load Playwright’s jpeg-js, and the calling thread takes the next', async () => {
    const lost = new PixelThread('/no/such/playwright/package.json', jpeg);
    thread = lost;
    await expect(lost.run(paint(frame(400, 300)))).rejects.toThrow();
    const painted = await lost.run(paint(frame(400, 300)));
    expect(gray(jpegBand(painted, 300, 110, 140, 110, 190).mean)).toBe(true);
  });
});
