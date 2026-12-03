import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { parseTraceTexts, traceFileRank } from '../../server/utils/trace-events';
import { TRACE_FORMAT, type RequestPart } from '../../server/utils/trace-format';
import { parseStacksTexts } from '../../server/utils/trace-insights';
import { parseZipSync } from '../utils/zip';

/**
 * Every recorded trace the tests and the demo hold, checked against what Piwi reads of a trace (`TRACE_FORMAT`): a
 * part a new Playwright writes that the list does not name fails here by name, until it is marked read or ignored.
 */
const FIXTURES = join(__dirname, '../fixtures');
const DEMO_TRACES = join(__dirname, '../../public/demo/traces');
const traces = [
  ...readdirSync(FIXTURES)
    .filter((name) => /^trace-.*\.zip$/.test(name))
    .map((name) => ({ name, path: join(FIXTURES, name) })),
  ...readdirSync(DEMO_TRACES)
    .filter((name) => name.endsWith('.zip'))
    .map((name) => ({ name: `demo/${name}`, path: join(DEMO_TRACES, name) })),
];

const require = createRequire(__filename);
const playwrightVersion = (require('@playwright/test/package.json') as { version: string }).version
  .split('.')
  .slice(0, 2)
  .join('.');
const EVIDENCE = `trace-evidence-${playwrightVersion}.zip`;

const REQUEST_PARTS: Record<RequestPart, (snapshot: Record<string, any>) => unknown> = {
  request: (snapshot) => snapshot.request,
  'request.postData': (snapshot) => snapshot.request?.postData,
  response: (snapshot) => snapshot.response,
  'response.content': (snapshot) => snapshot.response?.content,
};

/** Add `value`'s keys to the set kept under `name`, when it is an object. */
function addKeys(sets: Map<string, Set<string>>, name: string, value: unknown) {
  if (!value || typeof value !== 'object') return;
  const keys = sets.get(name) ?? sets.set(name, new Set()).get(name)!;
  for (const key of Object.keys(value)) keys.add(key);
}

/**
 * What one trace holds: its root files' kinds, folders, event types with their keys, snapshot keys, the keys of a
 * request's parts and event methods.
 */
function inventory(path: string) {
  const files = new Set<string>();
  const folders = new Set<string>();
  const types = new Map<string, Set<string>>();
  const snapshotKeys = new Map<string, Set<string>>();
  const requestKeys = new Map<string, Set<string>>();
  const eventMethods = new Set<string>();
  const resourceTypes = new Set<string>();
  const socketFiles = new Set<string>();
  const socketMessageKeys = new Set<string>();
  const entries = parseZipSync(readFileSync(path));
  for (const entry of entries) {
    const slash = entry.name.indexOf('/');
    if (slash >= 0) folders.add(entry.name.slice(0, slash));
    else files.add(entry.name.slice(entry.name.lastIndexOf('.') + 1));
    if (slash >= 0 || !/\.(trace|network)$/.test(entry.name)) continue;
    for (const line of entry.data.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as Record<string, unknown>;
      const type = String(event.type);
      addKeys(types, type, event);
      if (type === 'event') eventMethods.add(String(event.method));
      const snapshot = event.snapshot as Record<string, any> | undefined;
      if ((type === 'frame-snapshot' || type === 'resource-snapshot') && snapshot && typeof snapshot === 'object') {
        addKeys(snapshotKeys, type, snapshot);
      }
      if (type === 'resource-snapshot' && snapshot && typeof snapshot === 'object') {
        for (const [part, of] of Object.entries(REQUEST_PARTS)) addKeys(requestKeys, part, of(snapshot));
        if (typeof snapshot._resourceType === 'string') resourceTypes.add(snapshot._resourceType);
        const file = snapshot.response?.content?._file ?? snapshot.response?.content?._sha1;
        if (snapshot._resourceType === 'websocket' && typeof file === 'string') {
          socketFiles.add(`resources/${file.replace(/^resources\//, '')}`);
        }
      }
    }
  }
  for (const entry of entries) {
    if (!socketFiles.has(entry.name)) continue;
    for (const line of entry.data.toString('utf8').split('\n')) {
      if (line.trim()) for (const key of Object.keys(JSON.parse(line))) socketMessageKeys.add(key);
    }
  }
  return { files, folders, types, snapshotKeys, requestKeys, eventMethods, resourceTypes, socketMessageKeys };
}

/** The texts of a trace's root files of one kind, in the order the parser reads them. */
function rootTexts(path: string, suffix: string): string[] {
  return parseZipSync(readFileSync(path))
    .filter((entry) => !entry.name.includes('/') && entry.name.endsWith(suffix))
    .sort((a, b) => traceFileRank(a.name) - traceFileRank(b.name))
    .map((entry) => entry.data.toString('utf8'));
}

describe('the trace format watch', () => {
  test(`the evidence trace is recorded with the workspace's Playwright (${playwrightVersion})`, () => {
    expect(
      existsSync(join(FIXTURES, EVIDENCE)),
      `tests/fixtures/${EVIDENCE} is missing: record it with \`node scripts/record-evidence-trace.mjs\``,
    ).toBe(true);
  });

  test.each(traces)('every part of $name is listed as read or ignored', ({ path }) => {
    const found = inventory(path);
    const unlisted: string[] = [];
    for (const kind of found.files) if (!TRACE_FORMAT.files[kind]) unlisted.push(`root file kind ".${kind}"`);
    for (const folder of found.folders) if (!TRACE_FORMAT.folders[folder]) unlisted.push(`folder "${folder}/"`);
    for (const [type, keys] of found.types) {
      const listed = TRACE_FORMAT.types[type];
      if (!listed) {
        unlisted.push(`event type "${type}"`);
        continue;
      }
      for (const key of keys) if (!listed.keys[key]) unlisted.push(`key "${key}" of event type "${type}"`);
    }
    for (const [type, keys] of found.snapshotKeys) {
      const listed = TRACE_FORMAT.snapshotKeys[type as keyof typeof TRACE_FORMAT.snapshotKeys];
      for (const key of keys) if (!listed[key]) unlisted.push(`key "${key}" of a ${type}'s snapshot`);
    }
    for (const [part, keys] of found.requestKeys) {
      const listed = TRACE_FORMAT.requestKeys[part as RequestPart];
      for (const key of keys) if (!listed[key]) unlisted.push(`key "${key}" of a request's ${part}`);
    }
    for (const method of found.eventMethods)
      if (!TRACE_FORMAT.eventMethods[method]) unlisted.push(`event method "${method}"`);
    for (const key of found.socketMessageKeys)
      if (!TRACE_FORMAT.socketMessageKeys[key]) unlisted.push(`key "${key}" of a WebSocket's message`);
    expect(
      unlisted,
      'list each in TRACE_FORMAT (server/utils/trace-format.ts), read or ignored with the reason',
    ).toEqual([]);
  });

  test('the evidence trace holds every kind of content it was recorded for', () => {
    const found = inventory(join(FIXTURES, EVIDENCE));
    expect([...found.folders].sort()).toEqual(
      expect.arrayContaining(['aria', 'attachments', 'resources', 'screencast', 'screenshots', 'src']),
    );
    expect([...found.eventMethods]).toEqual(
      expect.arrayContaining(['dialog', 'download', 'page', 'pageClosed', 'pageError']),
    );
    expect([...found.types.keys()]).toEqual(
      expect.arrayContaining([
        'before',
        'after',
        'log',
        'input',
        'console',
        'error',
        'stdout',
        'stderr',
        'frame-snapshot',
        'aria-snapshot',
        'screenshot',
      ]),
    );
    expect([...found.types.get('after')!]).toEqual(expect.arrayContaining(['result', 'attachments']));
    expect([...found.snapshotKeys.get('resource-snapshot')!]).toEqual(
      expect.arrayContaining(['_wasFulfilled', '_wasAborted', '_wasContinued', '_apiRequestRef']),
    );
    expect(found.requestKeys.get('request')).toContain('postData');
    expect(found.resourceTypes).toContain('websocket');
    expect([...found.socketMessageKeys]).toEqual(expect.arrayContaining(['type', 'time', 'opcode', 'data']));
  });

  test.each(traces)('every stack $name holds belongs to an action the parser reads', ({ path }) => {
    const texts = rootTexts(path, '.stacks');
    if (texts.length === 0) return;
    const stacks = parseStacksTexts(texts);
    expect(stacks, 'the .stacks file no longer parses').not.toBeNull();
    const callIds = new Set(parseTraceTexts(rootTexts(path, '.trace')).actions.map((a) => a.callId));
    const strays = [...stacks!.byCallId.keys()].filter((id) => !callIds.has(id));
    expect(strays, 'stack ids that name no action: the call id format changed').toEqual([]);
  });

  test('every entry says what reads it or why nothing does', () => {
    const uses = [
      ...Object.values(TRACE_FORMAT.files),
      ...Object.values(TRACE_FORMAT.folders),
      ...Object.values(TRACE_FORMAT.types).flatMap((type) => [type.use, ...Object.values(type.keys)]),
      ...Object.values(TRACE_FORMAT.snapshotKeys).flatMap((keys) => Object.values(keys)),
      ...Object.values(TRACE_FORMAT.requestKeys).flatMap((keys) => Object.values(keys)),
      ...Object.values(TRACE_FORMAT.eventMethods),
      ...Object.values(TRACE_FORMAT.socketMessageKeys),
    ];
    for (const use of uses) expect(('read' in use ? use.read : use.ignored).trim().length).toBeGreaterThan(5);
  });
});
