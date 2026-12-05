import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { shardRecordCi } from '../src/internal/support/shard-record.js';
import { loadShardsPackage, readTimingsJson } from '../src/internal/support/shard-timings.js';

const folders: string[] = [];

/** A project folder outside the repository, so nothing resolves the workspace's packages from it. */
function projectOutsideRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-shard-timings-'));
  folders.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), '{}');
  return dir;
}

/** A project outside the repository with a `@piwitests/shards` whose main file is `source`. */
function projectWithShards(source: string): string {
  const dir = projectOutsideRepo();
  const pkg = path.join(dir, 'node_modules', '@piwitests', 'shards');
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"@piwitests/shards","main":"index.js"}');
  fs.writeFileSync(path.join(pkg, 'index.js'), source);
  return dir;
}

afterEach(() => {
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadShardsPackage', () => {
  it('says how to install @piwitests/shards when the project lacks it', () => {
    expect(() => loadShardsPackage(projectOutsideRepo())).toThrow(
      '@piwitests/shards is not installed: npm install --save-dev @piwitests/shards',
    );
  });

  it('refuses a @piwitests/shards of another API version, or one that lacks its functions', () => {
    expect(() =>
      loadShardsPackage(
        projectWithShards('module.exports = { SHARDS_API: 2, readTimingsFile() {}, splitListing() {} };'),
      ),
    ).toThrow('the installed @piwitests/shards speaks API 2, not 1');
    expect(() => loadShardsPackage(projectWithShards('module.exports = { SHARDS_API: 1 };'))).toThrow(
      'lacks readTimingsFile or splitListing',
    );
  });

  it('passes on the error of an installed package that fails to load', () => {
    expect(() => loadShardsPackage(projectWithShards("require('./gone.js');"))).toThrow(
      /Cannot find module '\.\/gone\.js'/,
    );
  });

  it('loads the workspace’s package from a project inside the repository', () => {
    const shards = loadShardsPackage(import.meta.dirname);
    expect(typeof shards.splitListing).toBe('function');
  });
});

describe('readTimingsJson', () => {
  it('tells a missing file from one that is not JSON, and hashes the bytes it read', () => {
    const dir = projectOutsideRepo();
    expect(readTimingsJson(path.join(dir, 'none.json'))).toEqual({ kind: 'missing' });
    fs.writeFileSync(path.join(dir, 'bad.json'), '{');
    expect(readTimingsJson(path.join(dir, 'bad.json'))).toMatchObject({ kind: 'unreadable' });
    fs.writeFileSync(path.join(dir, 'ok.json'), '{"kind":"timings"}');
    expect(readTimingsJson(path.join(dir, 'ok.json'))).toEqual({
      kind: 'read',
      json: { kind: 'timings' },
      hash: '10a96ae89aaa639afc15e4b08d7966ff57620617ec46e4c914cd346ea97c62e2',
    });
  });
});

describe('shardRecordCi', () => {
  it('names the pipeline, attempt and job of each CI provider it knows, and none elsewhere', () => {
    expect(
      shardRecordCi({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2', GITHUB_JOB: 'e2e' }),
    ).toEqual({ provider: 'github', pipeline: '42', attempt: 2, job: 'e2e' });
    expect(shardRecordCi({ GITLAB_CI: 'true', CI_PIPELINE_ID: '7', CI_JOB_ID: '9' })).toEqual({
      provider: 'gitlab',
      pipeline: '7',
      attempt: null,
      job: '9',
    });
    expect(shardRecordCi({ TF_BUILD: 'True', BUILD_BUILDID: '5', SYSTEM_JOBATTEMPT: 'x' })).toMatchObject({
      provider: 'azure',
      attempt: null,
    });
    expect(shardRecordCi({ GITHUB_RUN_ID: '42' })).toBeNull();
  });
});
