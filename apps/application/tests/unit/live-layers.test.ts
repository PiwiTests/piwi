import { describe, expect, test } from 'vitest';
import type { LaneThumb, PageEvent } from '@piwitests/core/live-layers';
import { addLaneEvent, addLaneThumb, emptyLaneEvents, type LaneEvents } from '../../app/utils/live-layers';

/**
 * What the lane panel holds of a worker's layers: the page's events newest first and capped, a pending request on one
 * line, a backend's log under its request whichever came first, and the counts of what is not shown; the filmstrip one
 * image per call, in its calls' order, whatever the worker sends again.
 */

const AT = 1_800_000_000_000;

function told(events: PageEvent[], max?: number): LaneEvents {
  return events.reduce((list, event, i) => addLaneEvent(list, event, AT + i, max), emptyLaneEvents());
}

const kinds = (list: LaneEvents) => list.shown.map((line) => line.event.kind);

describe('the page’s events', () => {
  test('are listed newest first, the oldest let go past the cap, and the worker’s dropped ones counted', () => {
    const list = told(
      [
        { kind: 'console', text: 'TypeError: price is undefined' },
        { kind: 'page-error', text: 'Uncaught ReferenceError: cart is not defined' },
        { kind: 'dropped', count: 7 },
        { kind: 'request-failed', method: 'GET', url: 'https://shop.test/api/cart', status: 500, failure: null },
      ],
      2,
    );
    expect(kinds(list)).toEqual(['request-failed', 'page-error']);
    expect(list.dropped).toBe(7);
    expect(list.letGo).toBe(1);
    expect(new Set(list.shown.map((line) => line.key)).size).toBe(2);
  });

  test('show a pending request on one line, its time growing until it ends', () => {
    const pending = (ms: number, done = false): PageEvent => ({
      kind: 'request-pending',
      id: 4,
      method: 'POST',
      url: 'https://shop.test/api/checkout',
      ms,
      done,
    });
    const list = told([
      pending(5_000),
      { kind: 'console', text: 'Still waiting' },
      pending(10_000),
      pending(17_200, true),
    ]);
    expect(kinds(list)).toEqual(['console', 'request-pending']);
    expect(list.shown[1]!.event).toMatchObject({ ms: 17_200, done: true });
  });

  test('put what a backend logged under its request, whichever came first', () => {
    const failed: PageEvent = {
      kind: 'request-failed',
      method: 'POST',
      url: 'https://shop.test/api/orders',
      status: 500,
      failure: null,
    };
    const logged = (text: string): PageEvent => ({
      kind: 'backend',
      method: 'POST',
      url: 'https://shop.test/api/orders',
      status: 500,
      level: 'error',
      text,
    });
    const after = told([failed, { kind: 'console', text: 'Order failed' }, logged('NullReferenceException')]);
    expect(kinds(after)).toEqual(['console', 'request-failed']);
    expect(after.shown[1]!.backend).toEqual([{ level: 'error', text: 'NullReferenceException' }]);
    const before = told([logged('Deadlock on orders'), logged('Retry failed'), failed]);
    expect(kinds(before)).toEqual(['request-failed']);
    expect(before.shown[0]!.backend.map((line) => line.text)).toEqual(['Deadlock on orders', 'Retry failed']);
    // Another request's log, or one no request listed, stands on its own line.
    const apart = told([failed, { ...logged('Slow query'), status: 200, level: 'warning' } as PageEvent]);
    expect(kinds(apart)).toEqual(['backend', 'request-failed']);
  });
});

describe('the filmstrip', () => {
  const shot = (call: string, index: number) => ({
    thumb: { call, title: `Click ${call}`, index, width: 320, height: 200, at: AT + index } satisfies LaneThumb,
  });

  test('holds one image per call, in the strip’s order, whatever the worker sends again', () => {
    let strip: Array<ReturnType<typeof shot>> = [];
    const letGo: string[] = [];
    // A late joiner hears the whole strip from its start, while a newer image may come first.
    for (const next of [shot('call@9', 3), shot('call@2', 1), shot('call@5', 2), shot('call@5', 2)]) {
      const kept = addLaneThumb(strip, next);
      strip = kept.strip;
      letGo.push(...kept.letGo.map((one) => one.thumb.call));
    }
    expect(strip.map((one) => one.thumb.call)).toEqual(['call@2', 'call@5', 'call@9']);
    expect(letGo).toEqual(['call@5']);
  });

  test('keeps the latest images past its size', () => {
    const kept = addLaneThumb([shot('a', 1), shot('b', 2)], shot('c', 3), 2);
    expect(kept.strip.map((one) => one.thumb.call)).toEqual(['b', 'c']);
    expect(kept.letGo.map((one) => one.thumb.call)).toEqual(['a']);
  });
});
