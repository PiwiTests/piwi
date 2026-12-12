/**
 * CI's time zone and locale as run variables: `TZ` and `LANG` with the values the runner snapshot of the project's
 * latest CI run records, offered beside a runner time zone or locale suspect and beside a requested run's runner time
 * zone and locale changes, so every run Piwi starts for the project runs in CI's. An offer is made only for a value the
 * project's run variables do not already hold, and a person who manages the project saves it in the run variables
 * setting: nothing here writes. Pure, shared by the server, the demo and the UI.
 */
import { runVariableValueProblem, type RunVariable } from '@piwitests/core/run-variables';
import type { WireRunnerEnvironment } from '@piwitests/core/wire';

/** The run variables CI's runner is offered as. */
export type CiRunVariableName = 'TZ' | 'LANG';

/** One run variable offered from CI's runner. */
export interface CiRunVariableOffer {
  name: CiRunVariableName;
  /** The value CI's runner records. */
  value: string;
  /**
   * Where the value comes from: the runner's own variable (`TZ`, `LC_ALL`, `LANG`), else what it ran in (`timeZone`,
   * `locale`, a BCP 47 locale written as a `LANG` value).
   */
  source: 'TZ' | 'LC_ALL' | 'LANG' | 'timeZone' | 'locale';
  /** What the project's run variables set it to now; null for nothing. */
  current: string | null;
  /** The browser's own setting for the Playwright config (`use.timezoneId`, `use.locale`), which Windows needs. */
  browserOption: { key: 'timezoneId' | 'locale'; value: string };
  /**
   * The project's environments whose own run variables set it (for `LANG`, `LANG` or `LC_ALL`), by name: their runs
   * keep their own value, set over the project's.
   */
  setBy: string[];
}

/** A project's environment, as far as the offers read it. */
export interface CiRunVariableEnvironment {
  name: string;
  runVariables: readonly RunVariable[];
}

/** What `GET /api/projects/:id/ci-run-variables` answers. */
export interface CiRunVariables {
  /** The CI run whose runner the values come from; null when no CI run on the default branch recorded one. */
  run: { id: number; branch: string; startTime: Date | string } | null;
  /** The offers, `TZ` then `LANG`, each only when the project's run variables do not hold its value. */
  offers: CiRunVariableOffer[];
}

/** The runner fields an offer reads. */
type CiRunner = Pick<WireRunnerEnvironment, 'timeZone' | 'tzVariable' | 'locale' | 'langVariables'>;

/** A value a run variable can hold, else null. */
function usable(name: CiRunVariableName, value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && runVariableValueProblem(name, trimmed) === null ? trimmed : null;
}

/** One locale variable's value in a snapshot's `langVariables` (`LANG=C.UTF-8 LC_TIME=en_GB.UTF-8`), else null. */
function langVariable(langVariables: string | null | undefined, name: string): string | null {
  for (const word of (langVariables ?? '').split(/\s+/)) {
    if (word.startsWith(`${name}=`)) return word.slice(name.length + 1) || null;
  }
  return null;
}

/** A BCP 47 locale as a `LANG` value: `en-US` gives `en_US.UTF-8`, `fr` gives `fr.UTF-8`; null for anything else. */
function langOfLocale(locale: string | null | undefined): string | null {
  const match = locale?.match(/^([a-z]{2,3})(?:-([A-Z]{2}))?(?:-|$)/);
  if (!match) return null;
  return `${match[1]}${match[2] ? `_${match[2]}` : ''}.UTF-8`;
}

/** A time zone's name as the tz database spells it: each part starts with a capital (`UTC`, `America/New_York`). */
const TZ_NAME = /^[A-Z][A-Za-z0-9_+-]*(?:\/[A-Z][A-Za-z0-9_+-]*)*$/;

/**
 * Whether `value` is a time zone `Intl` knows by name, spelled as the tz database spells it (`UTC`, `Europe/Paris`,
 * `Etc/UTC`): never a path (`:/etc/localtime`), an offset (`+01:00`) or a name in another case (`europe/paris`), which
 * a machine reads as UTC and Playwright refuses as a `timezoneId`.
 */
function isNamedTimeZone(value: string): boolean {
  if (!TZ_NAME.test(value)) return false;
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: value }).resolvedOptions().timeZone;
    return resolved === value || resolved.toLowerCase() !== value.toLowerCase();
  } catch {
    return false;
  }
}

/** A time zone a `TZ` run variable can hold by name, else null. */
function namedTimeZone(value: string | null | undefined): string | null {
  const usableValue = usable('TZ', value);
  return usableValue && isNamedTimeZone(usableValue) ? usableValue : null;
}

/** CI's `TZ` and where it comes from: the variable the runner set when it names a time zone, else the one it ran in. */
function ciTimeZone(runner: CiRunner): { value: string; source: 'TZ' | 'timeZone' } | null {
  const variable = namedTimeZone(runner.tzVariable);
  if (variable) return { value: variable, source: 'TZ' };
  const timeZone = namedTimeZone(runner.timeZone);
  return timeZone ? { value: timeZone, source: 'timeZone' } : null;
}

/**
 * CI's `TZ`: the variable the runner set when it names a time zone (`UTC`, `Europe/Paris`), else the time zone it ran
 * in. A `TZ` that names a file (`:/etc/localtime`) would mean each machine's own zone, so it is never offered.
 */
export function ciTimeZoneValue(runner: CiRunner): string | null {
  return ciTimeZone(runner)?.value ?? null;
}

/**
 * CI's `LANG`: the locale variable that decided the runner's locale, `LC_ALL` before `LANG`, else the locale it ran in
 * written as one (`en-US` gives `en_US.UTF-8`).
 */
export function ciLangValue(runner: CiRunner): string | null {
  return ciLang(runner)?.value ?? null;
}

/** {@link ciLangValue} and where it comes from. */
function ciLang(runner: CiRunner): { value: string; source: 'LC_ALL' | 'LANG' | 'locale' } | null {
  const all = usable('LANG', langVariable(runner.langVariables, 'LC_ALL'));
  if (all) return { value: all, source: 'LC_ALL' };
  const lang = usable('LANG', langVariable(runner.langVariables, 'LANG'));
  if (lang) return { value: lang, source: 'LANG' };
  const locale = usable('LANG', langOfLocale(runner.locale));
  return locale ? { value: locale, source: 'locale' } : null;
}

/**
 * The run variables CI's runner is offered as, `TZ` then `LANG`, each only when its value can be a run variable's and
 * `current`, the project's run variables, does not already set it to that value. `LANG` is not offered while they set
 * `LC_ALL`, which wins over it. Each names the `environments` whose own run variables set it over the project's.
 */
export function ciRunVariableOffers(
  runner: CiRunner,
  current: readonly RunVariable[],
  environments: readonly CiRunVariableEnvironment[] = [],
): CiRunVariableOffer[] {
  const currentOf = (name: string) => current.find((variable) => variable.name === name)?.value ?? null;
  const setBy = (...names: string[]) =>
    environments
      .filter((environment) => environment.runVariables.some((variable) => names.includes(variable.name)))
      .map((environment) => environment.name);
  const offers: CiRunVariableOffer[] = [];
  const timeZone = ciTimeZone(runner);
  if (timeZone && currentOf('TZ') !== timeZone.value) {
    offers.push({
      name: 'TZ',
      value: timeZone.value,
      source: timeZone.source,
      current: currentOf('TZ'),
      browserOption: { key: 'timezoneId', value: namedTimeZone(runner.timeZone) ?? timeZone.value },
      setBy: setBy('TZ'),
    });
  }
  const lang = ciLang(runner);
  const locale = runner.locale?.trim();
  if (lang && locale && currentOf('LC_ALL') === null && currentOf('LANG') !== lang.value) {
    offers.push({
      name: 'LANG',
      value: lang.value,
      source: lang.source,
      current: currentOf('LANG'),
      browserOption: { key: 'locale', value: locale },
      setBy: setBy('LANG', 'LC_ALL'),
    });
  }
  return offers;
}

/** `rows` with `variable` set: its value replacing the row of the same name, else added last. */
export function withRunVariable(rows: readonly RunVariable[], variable: RunVariable): RunVariable[] {
  if (!rows.some((row) => row.name === variable.name)) return [...rows, { ...variable }];
  return rows.map((row) => (row.name === variable.name ? { ...variable } : { ...row }));
}

/** The `?runVariable=` query that opens the run variables setting with `variable` filled in: `TZ=UTC`. */
export function runVariableQuery(variable: RunVariable): string {
  return `${variable.name}=${variable.value}`;
}

/** The variable a `?runVariable=` query fills in, `NAME=value`; null for anything else. */
export function parseRunVariableQuery(raw: unknown): RunVariable | null {
  if (typeof raw !== 'string') return null;
  const at = raw.indexOf('=');
  if (at <= 0) return null;
  return { name: raw.slice(0, at), value: raw.slice(at + 1) };
}

/** The flake suspect ids of a runner's time zone and locale (`environment:runnerTimeZone:UTC`), by the variable each offers. */
const SUSPECT_PREFIXES: ReadonlyArray<[CiRunVariableName, string]> = [
  ['TZ', 'environment:runnerTimeZone:'],
  ['LANG', 'environment:runnerLocale:'],
];

/**
 * The run variable a flake suspect offers CI's value of, with the value the failures share: `TZ` for a runner time zone
 * suspect, `LANG` for a runner locale one; null for any other suspect.
 */
export function suspectRunVariable(suspectId: string): { name: CiRunVariableName; value: string } | null {
  for (const [name, prefix] of SUSPECT_PREFIXES) {
    if (suspectId.startsWith(prefix) && suspectId.length > prefix.length) {
      return { name, value: suspectId.slice(prefix.length) };
    }
  }
  return null;
}

/**
 * Whether `offer` is CI's value of what a suspect's failures share: CI's runner ran in `value` (the time zone or locale
 * the offer's browser setting names).
 */
export function offerMatchesSuspect(offer: CiRunVariableOffer, value: string): boolean {
  return offer.browserOption.value === value;
}
