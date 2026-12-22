import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { TerminalProgress, printThroughFilter, printable, printableJson, terminalFeatures, terminalLink, writeData } from '../src/internal/support/terminal.js';

/**
 * What a run's terminal shows besides its lines: the run's page as a link and the run's progress in the terminal's tab
 * or taskbar, outside CI and in a terminal alone, the progress only where the terminal reads it, both turned off by
 * `PIWI_TERMINAL_PROGRESS=off`.
 */

describe('terminalFeatures', () => {
  it('links in any terminal outside CI, and shows progress in the terminals that read it', () => {
    expect(terminalFeatures({}, true)).toEqual({ links: true, progress: false });
    expect(terminalFeatures({ WT_SESSION: 'x' }, true)).toEqual({ links: true, progress: true });
    expect(terminalFeatures({ TERM_PROGRAM: 'ghostty' }, true)).toEqual({ links: true, progress: true });
    expect(terminalFeatures({ TERM_PROGRAM: 'WezTerm' }, true)).toEqual({ links: true, progress: false });
    expect(terminalFeatures({ ConEmuANSI: 'ON' }, true)).toEqual({ links: true, progress: true });
    expect(terminalFeatures({ TERM_PROGRAM: 'iTerm.app' }, true)).toEqual({ links: true, progress: false });
  });

  it('shows nothing in CI, to a file or a pipe, or with PIWI_TERMINAL_PROGRESS=off; on shows progress anywhere', () => {
    const none = { links: false, progress: false };
    expect(terminalFeatures({ WT_SESSION: 'x', CI: 'true' }, true)).toEqual(none);
    expect(terminalFeatures({ WT_SESSION: 'x' }, false)).toEqual(none);
    expect(terminalFeatures({ WT_SESSION: 'x', TERM: 'dumb' }, true)).toEqual(none);
    expect(terminalFeatures({ WT_SESSION: 'x', PIWI_TERMINAL_PROGRESS: 'off' }, true)).toEqual(none);
    expect(terminalFeatures({ PIWI_TERMINAL_PROGRESS: 'ON' }, true)).toEqual({ links: true, progress: true });
    expect(terminalFeatures({ PIWI_TERMINAL_PROGRESS: 'on' }, false)).toEqual(none);
  });
});

describe('terminalLink', () => {
  it('wraps the text in an OSC 8 link, and shows a URL or a text with a control character as text without them', () => {
    expect(terminalLink('https://dash.example.com/test-runs/42')).toBe(
      '\u001b]8;;https://dash.example.com/test-runs/42\u001b\\https://dash.example.com/test-runs/42\u001b]8;;\u001b\\',
    );
    expect(terminalLink('https://x\u001b]8;;evil', 'run')).toBe('run');
    expect(terminalLink('https://x/1\u001b]0;title\u0007')).toBe('https://x/1]0;title');
    expect(terminalLink('https://x/1\u009b2J')).toBe('https://x/12J');
  });
});

describe('TerminalProgress', () => {
  it('shows the share of tests that ended, red once one failed, each test once, and clears as the run ends', () => {
    const written: string[] = [];
    const progress = new TerminalProgress(4, (text) => written.push(text));
    progress.begin();
    progress.testEnded('a', false);
    progress.testEnded('a', false);
    progress.testEnded('b', true);
    // A test counted again with its latest outcome takes the place of the earlier one.
    progress.testEnded('b', false);
    progress.testEnded('c', false);
    progress.testEnded('d', false);
    progress.end();
    progress.end();
    expect(written).toEqual([
      '\u001b]9;4;1;0\u001b\\',
      '\u001b]9;4;1;25\u001b\\',
      '\u001b]9;4;2;50\u001b\\',
      '\u001b]9;4;1;50\u001b\\',
      '\u001b]9;4;1;75\u001b\\',
      '\u001b]9;4;1;100\u001b\\',
      '\u001b]9;4;0;0\u001b\\',
    ]);
  });

  it('keeps the failures counted as a test’s latest outcome replaces its earlier one', () => {
    const written: string[] = [];
    const progress = new TerminalProgress(10, (text) => written.push(text));
    progress.testEnded('a', true);
    progress.testEnded('a', true);
    progress.testEnded('b', true);
    progress.testEnded('a', false);
    progress.testEnded('b', false);
    expect(written[written.length - 1]).toBe('\u001b]9;4;1;20\u001b\\');
  });

  it('clears through the writer the process’s end gives', () => {
    const written: string[] = [];
    const atExit: string[] = [];
    const progress = new TerminalProgress(2, (text) => written.push(text));
    progress.begin();
    progress.end((text) => atExit.push(text));
    progress.end((text) => atExit.push(text));
    expect(atExit).toEqual(['\u001b]9;4;0;0\u001b\\']);
  });

  it('shows 0 for a run with no planned test', () => {
    const written: string[] = [];
    const progress = new TerminalProgress(0, (text) => written.push(text));
    progress.testEnded('a', false);
    expect(written).toEqual(['\u001b]9;4;1;0\u001b\\']);
  });
});

describe('printable', () => {
  it('drops what a terminal acts on, and keeps tabs, line feeds and other scripts', () => {
    expect(printable('a\u001b[31mred\u001b[0m b', {})).toBe('ared b');
    expect(printable('\u001b]8;;https://evil.example\u001b\\pay\u001b]8;;\u001b\\', {})).not.toMatch(/\u001b/);
    expect(printable('shown\rhidden\u0007\u009b2J\u007f', {})).toBe('shownhidden2J');
    expect(printable('tab\tline\nпроверка 購入 ✔', {})).toBe('tab\tline\nпроверка 購入 ✔');
  });

  it('leaves no line a CI would run as a command, in the CI that would run it alone', () => {
    const text = 'title\n::set-output name=x::y\n  ::add-mask::z\n##[error]no\n##vso[task.setvariable variable=a]b\n##teamcity[x]';
    expect(printable(text, {})).toBe(text);
    const github = printable(text, { GITHUB_ACTIONS: 'true' });
    expect(github).toContain('\n: :set-output name=x::y\n  : :add-mask::z\n# #[error]no');
    expect(github).not.toMatch(/^\s*::/m);
    expect(printable('a:\u0000:b\n:\u0007:error::x', { GITHUB_ACTIONS: 'true' })).toBe('a::b\n: :error::x');
    const azure = printable(text, { TF_BUILD: 'True' });
    expect(azure).toContain('# #[error]no\n# #vso[task.setvariable');
    expect(printable(text, { TEAMCITY_VERSION: '2026' })).toContain('# #teamcity[x]');
  });

  it('covers every string a command prints on the console', () => {
    const target = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const { log, error } = target;
    printThroughFilter(target);
    target.log('a\u001b[2Jb', 3);
    target.error('piwi: \u0007x');
    expect(log).toHaveBeenCalledWith('a[2Jb', 3);
    expect(error).toHaveBeenCalledWith('piwi: x');
  });

  it('writes data printable to a terminal and in a CI log, as it is to a file and to a pipe elsewhere', () => {
    const text = "'\u001b[2J' ##vso[task.prependpath]x";
    const written = (stream: object, env: NodeJS.ProcessEnv) => {
      const write = vi.fn();
      writeData(text, { ...stream, write } as never, env);
      return write.mock.calls[0]![0];
    };
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'piwi-data-')), 'out');
    const fd = fs.openSync(file, 'w');
    try {
      expect(written({ isTTY: false, fd: -1 }, {})).toBe(text);
      expect(written({ isTTY: true, fd: -1 }, {})).toBe("'[2J' ##vso[task.prependpath]x");
      expect(written({ isTTY: false, fd: -1 }, { TF_BUILD: 'True' })).toBe("'[2J' # #vso[task.prependpath]x");
      expect(written({ isTTY: false, fd }, { TF_BUILD: 'True' })).toBe(text);
    } finally {
      fs.closeSync(fd);
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
    }
  });

  it('keeps JSON the same data, in a form it has nothing to change in', () => {
    const value = { 'a\u0085': ['###[x] ##vso[y] ##TeamCity[z] ##[w] # ##', '\u001b[2J\u009b\u007f', '\n::error::x'] };
    const json = printableJson(JSON.stringify(value, null, 2));
    expect(JSON.parse(json)).toEqual(value);
    for (const env of [{}, { GITHUB_ACTIONS: 'true' }, { TF_BUILD: 'True' }, { TEAMCITY_VERSION: '2026' }]) {
      expect(printable(json, env)).toBe(json);
    }
  });
});
