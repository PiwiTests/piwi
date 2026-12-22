import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { applyRunOverrides, readCommandConnection } from '../src/internal/config/command-connection.js';
import { applyOptionsToEnv, resolveOptions, usedDesktopDiscovery } from '../src/internal/config/env.js';
import { flagsEnv } from '../src/internal/support/connection.js';
import { wrapConfig } from '../src/public/config-wrapper.js';

const TEAM = { serverUrl: 'https://team.example', apiKey: 'pd_team' };

let dir: string;

/** Put in the environment what a command run with these flags hands the run it starts. */
function startedWith(flags: { serverUrl?: string; apiKey?: string; project?: string }, apiKey: string | null): void {
  const env = flagsEnv(flags, { serverUrl: flags.serverUrl ?? TEAM.serverUrl, apiKey });
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
}

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-command-')));
  vi.stubEnv('PIWI_DESKTOP_CONFIG', path.join(dir, 'desktop.json'));
  for (const name of ['PIWI_DASHBOARD_URL', 'PIWI_API_KEY', 'PIWI_USERNAME', 'PIWI_PASSWORD', 'PIWI_PROJECT_NAME']) {
    vi.stubEnv(name, undefined);
  }
  for (const name of ['PIWI_COMMAND_CONNECTION', 'PIWI_DESKTOP_APP', 'PIWI_DEFAULTED_CAPTURE', 'CI']) {
    vi.stubEnv(name, undefined);
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('the connection a command names', () => {
  it('goes over the options of the config', () => {
    startedWith({ ...TEAM, project: 'web' }, TEAM.apiKey);
    const options = { serverUrl: 'https://config.example', apiKey: 'pd_config', username: 'me', projectName: 'other' };
    expect(resolveOptions(options)).toMatchObject({ ...TEAM, username: null, password: null, projectName: 'web' });
  });

  it('never sends a key of the config or of its .env to the URL of a flag', () => {
    fs.writeFileSync(path.join(dir, '.env'), 'PIWI_DASHBOARD_URL=https://file.example\nPIWI_API_KEY=pd_file\n');
    startedWith({ serverUrl: TEAM.serverUrl }, null);
    expect(resolveOptions({}, dir)).toMatchObject({ serverUrl: TEAM.serverUrl, apiKey: null });
    expect(resolveOptions({ apiKey: 'pd_config' }, dir)).toMatchObject({ serverUrl: TEAM.serverUrl, apiKey: null });
  });

  it('goes over a desktop app the environment prefers', () => {
    const app = { url: 'http://127.0.0.1:7495', token: 'pd_app', pid: process.pid };
    fs.writeFileSync(path.join(dir, 'desktop.json'), JSON.stringify(app));
    vi.stubEnv('PIWI_DESKTOP_APP', 'prefer');
    expect(resolveOptions({}).serverUrl).toBe(app.url);
    startedWith(TEAM, TEAM.apiKey);
    expect(resolveOptions({})).toMatchObject(TEAM);
    expect(usedDesktopDiscovery()).toBe(false);
  });

  it('leaves the connection of the config to a run whose command names a project alone', () => {
    startedWith({ project: 'web' }, null);
    const options = { serverUrl: 'https://config.example', apiKey: 'pd_config' };
    expect(resolveOptions(options)).toMatchObject({ ...options, projectName: 'web' });
  });

  it('is what the global setup and the workers read, over what the config writes', () => {
    startedWith({ serverUrl: TEAM.serverUrl, project: 'web' }, null);
    applyOptionsToEnv({ serverUrl: 'https://config.example', apiKey: 'pd_config', projectName: 'other' });
    expect(process.env.PIWI_DASHBOARD_URL).toBe(TEAM.serverUrl);
    expect(process.env.PIWI_API_KEY).toBeUndefined();
    expect(process.env.PIWI_PROJECT_NAME).toBe('web');

    process.env.PIWI_API_KEY = 'pd_loaded_by_the_config';
    wrapConfig({});
    expect(process.env.PIWI_API_KEY).toBeUndefined();
  });

  it('is nothing when the variable holds nothing it can read', () => {
    for (const raw of ['', 'not json', 'null', '7', '{}', '{"apiKey":"k"}', '{"serverUrl":3}']) {
      expect(readCommandConnection({ PIWI_COMMAND_CONNECTION: raw })).toBeNull();
      const env = { PIWI_COMMAND_CONNECTION: raw, PIWI_DASHBOARD_URL: 'https://config.example' };
      applyRunOverrides(env);
      expect(env.PIWI_DASHBOARD_URL).toBe('https://config.example');
    }
  });
});
