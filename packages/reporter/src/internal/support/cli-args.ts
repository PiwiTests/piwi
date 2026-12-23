/**
 * How a `piwi` command reads its arguments: `--option value`, `--option=value`, flags, positional arguments and, for a
 * command that starts Playwright, what follows `--`. Anything the command does not declare is refused, never skipped.
 */

/** The options, flags and arguments a command takes. */
export interface CliArgsSpec {
  /** The options that take a value, given once. */
  values?: readonly string[];
  /** The options that take a value and may be given more than once. */
  lists?: readonly string[];
  /** The options that take none. */
  flags?: readonly string[];
  /** How many positional arguments it takes at most; none by default. */
  positionals?: number;
  /** Whether what follows `--` goes to `playwright test`. */
  playwrightArgs?: boolean;
}

/** A command line read. */
export interface CliArgs {
  positionals: string[];
  /** What follows `--`. */
  extra: string[];
  /** An option's value; undefined when it is not given. */
  value(name: string): string | undefined;
  /** Every value of a repeatable option, in order. */
  list(name: string): string[];
  has(flag: string): boolean;
}

/** `argv` split at its first `--`. */
function splitAtDashes(argv: readonly string[]): { own: string[]; extra: string[] | null } {
  const index = argv.indexOf('--');
  return index === -1 ? { own: [...argv], extra: null } : { own: argv.slice(0, index), extra: argv.slice(index + 1) };
}

/** Whether a command line asks for the command's help: `-h` or `--help` among its own arguments. */
export function wantsHelp(argv: readonly string[]): boolean {
  const { own } = splitAtDashes(argv);
  return own.includes('-h') || own.includes('--help');
}

/** What an unknown option may be instead, for its error. */
function unknownOption(name: string, spec: CliArgsSpec): string {
  return spec.playwrightArgs
    ? `unknown option ${name}: an option of playwright test goes after --`
    : `unknown option ${name}`;
}

/**
 * Read a command line. An empty argument is skipped, as a CI variable that is not set expands to one. Throws on an
 * option the command does not declare, one missing its value or given twice, and a positional argument too many. A value
 * that starts with `--` is given as `--option=value`.
 */
export function readCliArgs(argv: readonly string[], spec: CliArgsSpec): CliArgs {
  const { own, extra } = splitAtDashes(argv);
  if (extra !== null && !spec.playwrightArgs) throw new Error('unexpected argument "--"');
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < own.length; i++) {
    const arg = own[i]!;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const repeatable = spec.lists?.includes(name) ?? false;
    if (repeatable || spec.values?.includes(name)) {
      const value = eq > 0 ? arg.slice(eq + 1) : own[++i];
      if (value === undefined || value.trim() === '' || (eq < 0 && value.startsWith('--'))) {
        throw new Error(`${name} expects a value`);
      }
      const given = values.get(name) ?? [];
      if (given.length > 0 && !repeatable) throw new Error(`${name} is given twice`);
      values.set(name, [...given, value]);
    } else if (spec.flags?.includes(name)) {
      if (eq > 0) throw new Error(`${name} takes no value`);
      flags.add(name);
    } else if (arg === '') {
      continue;
    } else if (arg.startsWith('-') && arg !== '-') {
      throw new Error(unknownOption(name, spec));
    } else if (positionals.length >= (spec.positionals ?? 0)) {
      throw new Error(`unexpected argument "${arg}"`);
    } else {
      positionals.push(arg);
    }
  }
  return {
    positionals,
    extra: extra ?? [],
    value: (name) => values.get(name)?.[0],
    list: (name) => values.get(name) ?? [],
    has: (flag) => flags.has(flag),
  };
}

/** The options naming the dashboard a command talks to. */
export const CONNECTION_OPTIONS = ['--server-url', '--api-key'] as const;

/** The options naming the dashboard and the project a command talks about. */
export const PROJECT_OPTIONS = [...CONNECTION_OPTIONS, '--project'] as const;

/** The connection a command line names. */
export function connectionFlags(args: CliArgs): { serverUrl?: string; apiKey?: string; project?: string } {
  return { serverUrl: args.value('--server-url'), apiKey: args.value('--api-key'), project: args.value('--project') };
}

/** The error of a command that found no dashboard to talk to. */
export const NO_DASHBOARD =
  'No dashboard URL — pass --server-url or set PIWI_DASHBOARD_URL (environment or .env), or start the Piwi desktop app';

/** Parse a duration like `5m`, `90s`, `1h`, or a plain millisecond count, in ms; null for anything else. */
export function parseDuration(raw: string): number | null {
  const match = raw.trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2];
  const factor = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1000 : 1;
  const ms = Math.round(value * factor);
  return ms > 0 ? ms : null;
}
