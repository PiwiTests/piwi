import { describe, expect, it } from 'vitest';
import {
  ciLangValue,
  ciRunVariableOffers,
  ciTimeZoneValue,
  parseRunVariableQuery,
  runVariableQuery,
  withRunVariable,
} from '#shared/ci-run-variables';

const ciRunner = { timeZone: 'UTC', tzVariable: null, locale: 'en-US', langVariables: 'LANG=C.UTF-8' };

describe('CI’s time zone and locale as run variables', () => {
  it('reads the TZ variable the runner set before the time zone it ran in', () => {
    expect(ciTimeZoneValue({ timeZone: 'UTC' })).toBe('UTC');
    expect(ciTimeZoneValue({ timeZone: 'Etc/UTC', tzVariable: 'UTC' })).toBe('UTC');
    expect(ciTimeZoneValue({ timeZone: null })).toBeNull();
  });

  it('reads LC_ALL, then LANG, then the locale written as a LANG value', () => {
    expect(ciLangValue({ locale: 'en-US', langVariables: 'LANG=C.UTF-8 LC_ALL=de_DE.UTF-8' })).toBe('de_DE.UTF-8');
    expect(ciLangValue({ locale: 'en-US', langVariables: 'LANG=C.UTF-8 LC_TIME=fr_FR.UTF-8' })).toBe('C.UTF-8');
    expect(ciLangValue({ locale: 'en-US' })).toBe('en_US.UTF-8');
    expect(ciLangValue({ locale: 'fr' })).toBe('fr.UTF-8');
    expect(ciLangValue({ locale: 'not a locale' })).toBeNull();
  });

  it('offers TZ then LANG, with the browser setting the Playwright config takes on Windows', () => {
    expect(ciRunVariableOffers(ciRunner, [])).toEqual([
      { name: 'TZ', value: 'UTC', current: null, browserOption: { key: 'timezoneId', value: 'UTC' } },
      { name: 'LANG', value: 'C.UTF-8', current: null, browserOption: { key: 'locale', value: 'en-US' } },
    ]);
  });

  it('offers nothing the project’s run variables already hold, and names what they hold instead', () => {
    const offers = ciRunVariableOffers(ciRunner, [
      { name: 'TZ', value: 'UTC' },
      { name: 'LANG', value: 'fr_FR.UTF-8' },
    ]);
    expect(offers.map((offer) => [offer.name, offer.current])).toEqual([['LANG', 'fr_FR.UTF-8']]);
  });

  it('offers no locale for a runner that recorded none', () => {
    expect(ciRunVariableOffers({ timeZone: 'UTC', locale: null, langVariables: 'LANG=C.UTF-8' }, [])).toHaveLength(1);
  });

  it('fills a variable in by replacing the row of its name, else adding it last', () => {
    const rows = [
      { name: 'TENANT', value: 'acme' },
      { name: 'TZ', value: 'Europe/Paris' },
    ];
    expect(withRunVariable(rows, { name: 'TZ', value: 'UTC' })).toEqual([
      { name: 'TENANT', value: 'acme' },
      { name: 'TZ', value: 'UTC' },
    ]);
    expect(withRunVariable([], { name: 'LANG', value: 'C.UTF-8' })).toEqual([{ name: 'LANG', value: 'C.UTF-8' }]);
  });

  it('round-trips the query that opens the run variables setting filled in', () => {
    const query = runVariableQuery({ name: 'LANG', value: 'en_US.UTF-8' });
    expect(query).toBe('LANG=en_US.UTF-8');
    expect(parseRunVariableQuery(query)).toEqual({ name: 'LANG', value: 'en_US.UTF-8' });
    expect(parseRunVariableQuery('=UTC')).toBeNull();
    expect(parseRunVariableQuery(['TZ=UTC'])).toBeNull();
  });
});
