import { describe, expect, it } from 'vitest';
import { parseDuration, readCliArgs, wantsHelp } from '../src/internal/support/cli-args.js';

const SPEC = { values: ['--name'], lists: ['--env'], flags: ['--json'], positionals: 1 };

describe('readCliArgs', () => {
  it('reads options in both forms, repeated ones in order, flags and positional arguments anywhere', () => {
    const args = readCliArgs(['--json', '--name=a=b', 'first', '--env', 'A=1', '--env=B=2'], SPEC);
    expect(args.value('--name')).toBe('a=b');
    expect(args.list('--env')).toEqual(['A=1', 'B=2']);
    expect(args.has('--json')).toBe(true);
    expect(args.positionals).toEqual(['first']);
    expect(readCliArgs([], SPEC).value('--name')).toBeUndefined();
  });

  it.each([
    [['--nmae', 'x'], 'unknown option --nmae'],
    [['--nmae=x'], 'unknown option --nmae'],
    [['-j'], 'unknown option -j'],
    [['--name'], '--name expects a value'],
    [['--name='], '--name expects a value'],
    [['--name', ''], '--name expects a value'],
    [['--name', '--json'], '--name expects a value'],
    [['--name', 'a', '--name=b'], '--name is given twice'],
    [['--json=false'], '--json takes no value'],
    [['a', 'b'], 'unexpected argument "b"'],
    [['--', 'x'], 'unexpected argument "--"'],
  ])('refuses %j', (argv, message) => {
    expect(() => readCliArgs(argv, SPEC)).toThrow(message);
  });

  it('skips an empty argument, and takes a negative number or a dash as a value', () => {
    expect(readCliArgs(['', 'a', ''], SPEC).positionals).toEqual(['a']);
    expect(readCliArgs(['--name', '-3'], SPEC).value('--name')).toBe('-3');
    expect(readCliArgs(['-'], SPEC).positionals).toEqual(['-']);
  });

  it('hands what follows -- to Playwright, unread, for a command that starts it', () => {
    const run = { ...SPEC, playwrightArgs: true };
    expect(readCliArgs(['a', '--', '--headed', '--name'], run).extra).toEqual(['--headed', '--name']);
    expect(() => readCliArgs(['--headed'], run)).toThrow(
      'unknown option --headed: an option of playwright test goes after --',
    );
  });
});

describe('wantsHelp', () => {
  it('is asked anywhere among the command’s own arguments, never among Playwright’s', () => {
    expect(wantsHelp(['smoke', '--help'])).toBe(true);
    expect(wantsHelp(['-h'])).toBe(true);
    expect(wantsHelp(['smoke', '--', '--help'])).toBe(false);
    expect(wantsHelp(['help'])).toBe(false);
  });
});

describe('parseDuration', () => {
  it('parses units and plain millisecond counts', () => {
    expect(parseDuration('5m')).toBe(300_000);
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('1h')).toBe(3_600_000);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('300000')).toBe(300_000);
  });

  it('rejects nonsense', () => {
    expect(parseDuration('soon')).toBeNull();
    expect(parseDuration('0')).toBeNull();
    expect(parseDuration('-5m')).toBeNull();
  });
});
