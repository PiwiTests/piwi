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
  /** What the project's run variables set it to now; null for nothing. */
  current: string | null;
  /** The browser's own setting for the Playwright config (`use.timezoneId`, `use.locale`), which Windows needs. */
  browserOption: { key: 'timezoneId' | 'locale'; value: string };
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

/** CI's `TZ`: the variable the runner set, else the time zone it ran in. */
export function ciTimeZoneValue(runner: CiRunner): string | null {
  return usable('TZ', runner.tzVariable) ?? usable('TZ', runner.timeZone);
}

/**
 * CI's `LANG`: the locale variable that decided the runner's locale, `LC_ALL` before `LANG`, else the locale it ran in
 * written as one (`en-US` gives `en_US.UTF-8`).
 */
export function ciLangValue(runner: CiRunner): string | null {
  return (
    usable('LANG', langVariable(runner.langVariables, 'LC_ALL')) ??
    usable('LANG', langVariable(runner.langVariables, 'LANG')) ??
    usable('LANG', langOfLocale(runner.locale))
  );
}

/**
 * The run variables CI's runner is offered as, `TZ` then `LANG`, each only when its value can be a run variable's and
 * `current`, the project's run variables, does not already set it to that value.
 */
export function ciRunVariableOffers(runner: CiRunner, current: readonly RunVariable[]): CiRunVariableOffer[] {
  const currentOf = (name: string) => current.find((variable) => variable.name === name)?.value ?? null;
  const offers: CiRunVariableOffer[] = [];
  const timeZone = ciTimeZoneValue(runner);
  if (timeZone && currentOf('TZ') !== timeZone) {
    offers.push({
      name: 'TZ',
      value: timeZone,
      current: currentOf('TZ'),
      browserOption: { key: 'timezoneId', value: runner.timeZone?.trim() || timeZone },
    });
  }
  const lang = ciLangValue(runner);
  const locale = runner.locale?.trim();
  if (lang && locale && currentOf('LANG') !== lang) {
    offers.push({
      name: 'LANG',
      value: lang,
      current: currentOf('LANG'),
      browserOption: { key: 'locale', value: locale },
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
