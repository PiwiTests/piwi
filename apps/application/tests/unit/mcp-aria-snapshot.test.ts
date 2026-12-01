import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import * as schema from '../../server/database/schema.sqlite';
import { openTempDb, type TempDb } from './temp-db';
import type { McpContext } from '../../server/utils/mcp/tools';
import type { User } from '../../server/database/schema';
import { InstanceRole, ProjectRole, buildAccessSummary } from '#shared/permissions';
import { MCP_ARIA_FOCUS_CHARS, MCP_ARIA_PART_CHARS } from '#shared/mcp-tools';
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

let db: TempDb;
let close: () => Promise<void>;

beforeAll(async () => {
  ({ db, close } = await openTempDb());
  await db.insert(schema.projects).values({ id: 1, name: 'shop' });
  await db.insert(schema.testCases).values([
    { id: 1, projectId: 1, title: 'opens the menu', filePath: 'tests/m.spec.ts' },
    { id: 2, projectId: 1, title: 'opens a short menu', filePath: 'tests/m.spec.ts' },
  ]);
  await db
    .insert(schema.testRuns)
    .values({ id: 1, projectId: 1, status: 'failed', startTime: new Date('2026-11-30T10:00:00Z') });
  await db.insert(schema.testRunsCases).values([
    { id: 10, testRunId: 1, testCaseId: 1, status: 'failed', error: MENU_ERROR, ariaSnapshot: SNAPSHOT },
    { id: 11, testRunId: 1, testCaseId: 2, status: 'failed', error: MENU_ERROR, ariaSnapshot: pageSnapshot(2, 2) },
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

  test('get_test_case_context keeps the open menu in its ARIA snapshot section', async () => {
    const result = (await tool('get_test_case_context')(db as never, { executionId: 10 }, viewer)) as { text: string };
    const section = result.text.slice(result.text.indexOf('### ARIA Snapshot'));
    expect(section).toContain('- menu "Dashboard" [ref=e350]:');
    expect(section).toMatch(/# … \d+ lines left out\n/);
  });

  test('get_test_run_case reads the whole snapshot part after part', async () => {
    const parts: string[] = [];
    let offset: number | undefined;
    do {
      const result = (await tool('get_test_run_case')(
        db as never,
        { executionId: 10, include: ['aria'], ...(offset != null ? { ariaOffset: offset } : {}) },
        viewer,
      )) as AriaFields;
      expect(result.ariaSnapshot!.length).toBeLessThanOrEqual(MCP_ARIA_PART_CHARS);
      expect(result.ariaSnapshotChars).toBe(SNAPSHOT.length);
      expect(result.ariaSnapshotOffset).toBe(offset);
      parts.push(result.ariaSnapshot!);
      offset = result.ariaSnapshotNextOffset;
    } while (offset != null);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.join('\n')).toBe(SNAPSHOT);
  });

  test('get_test_run_case reads from an offset explain_failure names, with no include', async () => {
    const explained = (await tool('explain_failure')(db as never, { executionId: 10 }, viewer)) as AriaFields;
    const offset = Number(/ariaOffset (\d+)/.exec(explained.ariaSnapshot!)![1]);
    const result = (await tool('get_test_run_case')(
      db as never,
      { executionId: 10, include: ['steps'], ariaOffset: offset, ariaMaxChars: 1000 },
      viewer,
    )) as AriaFields;
    expect(SNAPSHOT.startsWith(result.ariaSnapshot!, offset)).toBe(true);
    expect(result.ariaSnapshot!.length).toBeLessThanOrEqual(1000);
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
