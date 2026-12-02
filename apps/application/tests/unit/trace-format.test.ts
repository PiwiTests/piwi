import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, test, expect } from 'vitest';
import { TRACE_FORMAT } from '../../server/utils/trace-format';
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

/** What one trace holds: its root files' kinds, folders, event types with their keys, snapshot keys and event methods. */
function inventory(path: string) {
  const files = new Set<string>();
  const folders = new Set<string>();
  const types = new Map<string, Set<string>>();
  const snapshotKeys = new Map<string, Set<string>>();
  const eventMethods = new Set<string>();
  for (const entry of parseZipSync(readFileSync(path))) {
    const slash = entry.name.indexOf('/');
    if (slash >= 0) folders.add(entry.name.slice(0, slash));
    else files.add(entry.name.slice(entry.name.lastIndexOf('.') + 1));
    if (slash >= 0 || !/\.(trace|network)$/.test(entry.name)) continue;
    for (const line of entry.data.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as Record<string, unknown>;
      const type = String(event.type);
      for (const key of Object.keys(event)) (types.get(type) ?? types.set(type, new Set()).get(type)!).add(key);
      if (type === 'event') eventMethods.add(String(event.method));
      const snapshot = event.snapshot;
      if ((type === 'frame-snapshot' || type === 'resource-snapshot') && snapshot && typeof snapshot === 'object') {
        for (const key of Object.keys(snapshot)) {
          (snapshotKeys.get(type) ?? snapshotKeys.set(type, new Set()).get(type)!).add(key);
        }
      }
    }
  }
  return { files, folders, types, snapshotKeys, eventMethods };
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
    for (const method of found.eventMethods)
      if (!TRACE_FORMAT.eventMethods[method]) unlisted.push(`event method "${method}"`);
    expect(
      unlisted,
      'list each in TRACE_FORMAT (server/utils/trace-format.ts), read or ignored with the reason',
    ).toEqual([]);
  });

  test('the evidence trace holds every kind of content it was recorded for', () => {
    const found = inventory(join(FIXTURES, EVIDENCE));
    expect([...found.folders].sort()).toEqual(
      expect.arrayContaining(['attachments', 'resources', 'screencast', 'src']),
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
      ]),
    );
    expect([...found.types.get('after')!]).toEqual(expect.arrayContaining(['result', 'attachments']));
    expect(found.snapshotKeys.get('resource-snapshot')).toContain('_wasFulfilled');
    expect(found.snapshotKeys.get('resource-snapshot')).toContain('_apiRequestRef');
  });

  test('every entry says what reads it or why nothing does', () => {
    const uses = [
      ...Object.values(TRACE_FORMAT.files),
      ...Object.values(TRACE_FORMAT.folders),
      ...Object.values(TRACE_FORMAT.types).flatMap((type) => [type.use, ...Object.values(type.keys)]),
      ...Object.values(TRACE_FORMAT.snapshotKeys).flatMap((keys) => Object.values(keys)),
      ...Object.values(TRACE_FORMAT.eventMethods),
    ];
    for (const use of uses) expect(('read' in use ? use.read : use.ignored).trim().length).toBeGreaterThan(5);
  });
});
