import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import type { McpContext } from '../../server/utils/mcp/tools';
import type { User } from '../../server/database/schema';
import { InstanceRole, ProjectRole, buildAccessSummary } from '#shared/permissions';
import {
  MCP_ARIA_FOCUS_CHARS,
  MCP_ARIA_PART_CHARS,
  MCP_ARIA_PART_MAX_CHARS,
  MCP_ARIA_PART_MIN_CHARS,
} from '#shared/mcp-tools';
import { MENU_ERROR, pageSnapshot } from './aria-page-snapshot';

/**
 * An agent reads a failure's ARIA snapshot through the MCP tools: `explain_failure` and `get_test_case_context` give
 * the lines the failure is about, and `get_test_run_case` reads the whole in parts.
 */

// The schema barrel picks the PostgreSQL schema when PIWI_DATABASE_URL is set,
// so clear it before the modules under test load.
delete process.env.PIWI_DATABASE_URL;
vi.stubGlobal('getAppSetting', async () => null);

const { MCP_TOOLS } = await import('../../server/utils/mcp/tools');

const tool = (name: string) => {
  const found = MCP_TOOLS.find((t) => t.name === name);
  if (!found) throw new Error(`no tool ${name}`);
  return found.handler;
};

const viewer: McpContext = {
  user: { id: 2, role: InstanceRole.MEMBER, name: 'Sam', username: 'sam' } as User,
  access: buildAccessSummary(InstanceRole.MEMBER, [{ projectId: 1, role: ProjectRole.VIEWER }]),
  scope: new Set([1]),
};

interface AriaFields {
  ariaSnapshot?: string;
  ariaSnapshotChars?: number;
  ariaSnapshotOffset?: number;
  ariaSnapshotNextOffset?: number;
}

const SNAPSHOT = pageSnapshot(200, 60);

/** An assertion on a cell far down the table, which only the failing locator brings into the cut. */
const CELL_ERROR = "Error: expect(locator).toBeVisible() failed\n\nLocator: getByRole('cell', { name: 'Value 50' })";

const getCase = (args: Record<string, unknown>, ctx: McpContext = viewer) =>
  tool('get_test_run_case')(db as never, { executionId: 10, ...args }, ctx) as Promise<AriaFields>;

let db: TempDb;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values({ id: 1, name: 'shop' });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, title: 'opens the menu', filePath: 'tests/m.spec.ts' },
    { id: 2, projectId: 1, title: 'opens a short menu', filePath: 'tests/m.spec.ts' },
    { id: 3, projectId: 1, title: 'shows the last order', filePath: 'tests/m.spec.ts' },
    { id: 4, projectId: 1, title: 'fails with no error', filePath: 'tests/m.spec.ts' },
  ]);
  await db
    .insert(schema.testRuns)
    .values({ id: 1, projectId: 1, status: 'failed', startTime: new Date('2026-11-30T10:00:00Z') });
  await db.insert(schema.testRunsCases).values([
    {
      id: 10,
      testRunId: 1,
      testCaseId: 1,
      status: 'failed',
      error: MENU_ERROR,
      ariaSnapshot: SNAPSHOT,
      consoleLogs: [{ type: 'log', text: 'menu opened', timestamp: 1 }],
    },
    { id: 11, testRunId: 1, testCaseId: 2, status: 'failed', error: MENU_ERROR, ariaSnapshot: pageSnapshot(2, 2) },
    { id: 12, testRunId: 1, testCaseId: 3, status: 'failed', error: CELL_ERROR, ariaSnapshot: SNAPSHOT },
    { id: 13, testRunId: 1, testCaseId: 4, status: 'failed', error: null, ariaSnapshot: SNAPSHOT },
  ]);
});

afterAll(async () => {
  await close();
});

describe('the ARIA snapshot an agent reads', () => {
  test('explain_failure keeps the open menu and gives the whole length', async () => {
    const result = (await tool('explain_failure')(db as never, { executionId: 10 }, viewer)) as AriaFields;
    expect(SNAPSHOT.length).toBeGreaterThan(MCP_ARIA_FOCUS_CHARS * 5);
    expect(result.ariaSnapshot!.length).toBeLessThanOrEqual(MCP_ARIA_FOCUS_CHARS);
    expect(result.ariaSnapshot).toContain('- menu "Dashboard" [ref=e350]:');
    expect(result.ariaSnapshot).toMatch(/# … \d+ lines left out \(ariaOffset \d+\)/);
    expect(result.ariaSnapshotChars).toBe(SNAPSHOT.length);
  });

  test('explain_failure keeps the element the failing locator names', async () => {
    const explain = (executionId: number) =>
      tool('explain_failure')(db as never, { executionId }, viewer) as Promise<AriaFields>;
    expect((await explain(12)).ariaSnapshot).toContain('cell "Value 50"');
    expect((await explain(13)).ariaSnapshot).not.toContain('cell "Value 50"');
  });

  test('get_test_case_context keeps the open menu in its ARIA snapshot section', async () => {
    const result = (await tool('get_test_case_context')(db as never, { executionId: 10 }, viewer)) as { text: string };
    const section = result.text.slice(result.text.indexOf('### ARIA Snapshot'));
    expect(section).toContain('- menu "Dashboard" [ref=e350]:');
    expect(section).toMatch(/# … \d+ lines left out\n/);
    expect(section).not.toContain('[truncated]');
  });

  test('get_test_run_case reads the whole snapshot part after part', async () => {
    const parts: string[] = [];
    let offset: number | undefined;
    do {
      const result = await getCase({ include: ['aria'], ...(offset != null ? { ariaOffset: offset } : {}) });
      expect(result.ariaSnapshot!.length).toBeLessThanOrEqual(MCP_ARIA_PART_CHARS);
      expect(result.ariaSnapshotChars).toBe(SNAPSHOT.length);
      expect(result.ariaSnapshotOffset).toBe(offset ?? 0);
      parts.push(result.ariaSnapshot!);
      offset = result.ariaSnapshotNextOffset;
    } while (offset != null);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('\n')).toBe(SNAPSHOT);
  });

  test('get_test_run_case reads the lines each left-out line of explain_failure stands for', async () => {
    const explained = (await tool('explain_failure')(db as never, { executionId: 10 }, viewer)) as AriaFields;
    const markers = [...explained.ariaSnapshot!.matchAll(/# … (\d+) lines? left out \(ariaOffset (\d+)\)/g)];
    expect(markers.length).toBeGreaterThan(1);
    const lines = SNAPSHOT.split('\n');
    for (const [, count, at] of markers) {
      const result = await getCase({ include: ['steps'], ariaOffset: Number(at), ariaMaxChars: 30_000 });
      const read = result.ariaSnapshot!.split('\n');
      // The marker's offset is a line start, and the lines from it are the ones the cut left out.
      const first = lines.findIndex((_, i) => lines.slice(0, i).join('\n').length + (i ? 1 : 0) === Number(at));
      expect(first).toBeGreaterThanOrEqual(0);
      expect(read.slice(0, Number(count))).toEqual(lines.slice(first, first + Number(count)));
      expect(explained.ariaSnapshot!.split('\n')).not.toContain(read[0]);
    }
  });

  test('get_test_run_case returns the snapshot for ariaMaxChars alone, within its bounds', async () => {
    const small = await getCase({ include: ['steps'], ariaMaxChars: 10 });
    expect(small.ariaSnapshot!.length).toBeGreaterThan(10);
    expect(small.ariaSnapshot!.length).toBeLessThanOrEqual(MCP_ARIA_PART_MIN_CHARS);
    expect((await getCase({ ariaMaxChars: 1e6 })).ariaSnapshot!.length).toBeLessThanOrEqual(MCP_ARIA_PART_MAX_CHARS);
    await expect(getCase({ ariaOffset: 'start' })).rejects.toThrow('ariaOffset');
  });

  test('a caller that cuts results gets parts that fit, with their place first', async () => {
    const result = await getCase({ ariaMaxChars: MCP_ARIA_PART_MAX_CHARS }, { ...viewer, resultChars: 12_000 });
    expect(result.ariaSnapshot!.length).toBeLessThanOrEqual(6000);
    const keys = Object.keys(result);
    expect(keys.indexOf('ariaSnapshotNextOffset')).toBeLessThan(keys.indexOf('ariaSnapshot'));
    expect(keys.indexOf('ariaSnapshot')).toBeLessThan(keys.indexOf('consoleLogs'));
  });

  test('a snapshot that fits comes whole, with no length or offsets', async () => {
    const whole = pageSnapshot(2, 2);
    for (const name of ['explain_failure', 'get_test_run_case']) {
      const result = (await tool(name)(db as never, { executionId: 11 }, viewer)) as AriaFields;
      expect(result.ariaSnapshot).toBe(whole);
      expect(result.ariaSnapshotChars).toBeUndefined();
      expect(result.ariaSnapshotNextOffset).toBeUndefined();
    }
  });
});
