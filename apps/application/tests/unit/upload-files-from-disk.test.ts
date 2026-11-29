import { describe, expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The routes that take a run's files as a multipart upload, streamed to temp files. */
const ROUTES = ['server/api/test-runs/upload.post.ts', 'server/api/test-runs/[id]/case-files.post.ts'];

/** The import of an archive and the routes that hand it one, from an upload's temp file or a path of this machine. */
const IMPORTS = [
  'server/utils/import-archive.ts',
  'server/api/test-runs/import.post.ts',
  'server/api/desktop/import-local.post.ts',
];

describe('an import reads its archive by position', () => {
  test.each(IMPORTS)('%s reads no archive whole', (file) => {
    const source = readFileSync(join(__dirname, '../..', file), 'utf8');
    expect(source).not.toMatch(/\breadFile\(/);
  });
});

describe('the upload routes store a file from its temp file', () => {
  test.each(ROUTES)('%s reads no uploaded file whole', (route) => {
    const source = readFileSync(join(__dirname, '../..', route), 'utf8');
    expect(source).not.toMatch(/\breadFile\(/);
    expect(source).toMatch(/\bwriteFileFrom\(/);
  });
});
