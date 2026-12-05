/**
 * The widgets of a saved dashboard asked for in the same tick share one
 * request, `GET /api/dashboards/[id]/widgets?keys=…`, whose answer is one JSON
 * line per widget as each is computed. Each widget's promise settles with its
 * line: its data, or an error shaped as `$fetch` throws one, so `errorMessage`
 * reads it the same.
 */

interface Waiter {
  resolve: (data: unknown) => void;
  reject: (error: unknown) => void;
}

interface Batch {
  baseURL: string;
  dashboardId: string;
  query: Record<string, string>;
  waiters: Map<string, Waiter[]>;
}

const pending = new Map<string, Batch>();

/** An error shaped as `$fetch`'s: `message`, `statusCode` and `data.message`. */
export function widgetError(statusCode: number, message: string): Error {
  return Object.assign(new Error(message), { statusCode, data: { statusCode, message } });
}

/** One widget's data, fetched with the other widgets asked for in the same tick. */
export function fetchBatchedDashboardWidget<T>(
  baseURL: string,
  dashboardId: string,
  widgetKey: string,
  query: Record<string, string>,
): Promise<T> {
  const batchKey = JSON.stringify([baseURL, dashboardId, Object.entries(query).sort()]);
  let batch = pending.get(batchKey);
  if (!batch) {
    batch = { baseURL, dashboardId, query, waiters: new Map() };
    pending.set(batchKey, batch);
    const started = batch;
    setTimeout(() => {
      pending.delete(batchKey);
      void sendBatch(started);
    }, 0);
  }
  return new Promise<T>((resolve, reject) => {
    const list = batch.waiters.get(widgetKey) ?? [];
    list.push({ resolve: resolve as (data: unknown) => void, reject });
    batch.waiters.set(widgetKey, list);
  });
}

function settle(batch: Batch, key: string, outcome: { data: unknown } | { error: unknown }): void {
  const list = batch.waiters.get(key);
  if (!list) return;
  batch.waiters.delete(key);
  for (const waiter of list) {
    if ('error' in outcome) waiter.reject(outcome.error);
    else waiter.resolve(outcome.data);
  }
}

function settleLine(batch: Batch, line: string): void {
  if (!line.trim()) return;
  const parsed = JSON.parse(line) as {
    key: string;
    data?: unknown;
    error?: { statusCode: number; message: string };
  };
  if (parsed.error) settle(batch, parsed.key, { error: widgetError(parsed.error.statusCode, parsed.error.message) });
  else settle(batch, parsed.key, { data: parsed.data });
}

async function sendBatch(batch: Batch): Promise<void> {
  const params = new URLSearchParams(batch.query);
  params.set('keys', [...batch.waiters.keys()].join(','));
  const url = `${batch.baseURL.replace(/\/$/, '')}/api/dashboards/${encodeURIComponent(batch.dashboardId)}/widgets?${params}`;
  try {
    const response = await fetch(url, { headers: { accept: 'application/x-ndjson' }, credentials: 'same-origin' });
    if (!response.ok || !response.body) {
      const body = (await response.json().catch(() => null)) as { message?: string } | null;
      throw widgetError(response.status, body?.message ?? response.statusText);
    }
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffered = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffered += value;
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        settleLine(batch, buffered.slice(0, newline));
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
      }
    }
    settleLine(batch, buffered);
    for (const key of [...batch.waiters.keys()]) {
      settle(batch, key, { error: widgetError(500, 'The dashboard sent no answer for this widget') });
    }
  } catch (error) {
    for (const key of [...batch.waiters.keys()]) settle(batch, key, { error });
  }
}
