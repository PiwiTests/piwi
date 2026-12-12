import { describe, expect, it } from 'vitest';
import {
  ciLangValue,
  ciRunVariableOffers,
  ciTimeZoneValue,
  offerMatchesSuspect,
  parseRunVariableQuery,
  runVariableQuery,
  suspectRunVariable,
  withRunVariable,
} from '#shared/ci-run-variables';

const ciRunner = { timeZone: 'UTC', tzVariable: null, locale: 'en-US', langVariables: 'LANG=C.UTF-8' };

describe('CI’s time zone and locale as run variables', () => {
  it('reads the TZ variable the runner set before the time zone it ran in', () => {
    expect(ciTimeZoneValue({ timeZone: 'UTC' })).toBe('UTC');
    expect(ciTimeZoneValue({ timeZone: 'Etc/UTC', tzVariable: 'UTC' })).toBe('UTC');
    expect(ciTimeZoneValue({ timeZone: null })).toBeNull();
  });

  it('reads the time zone the runner ran in when its TZ names a file or no zone', () => {
    expect(ciTimeZoneValue({ timeZone: 'UTC', tzVariable: ':/etc/localtime' })).toBe('UTC');
    expect(ciTimeZoneValue({ timeZone: 'Europe/Paris', tzVariable: 'Not/AZone' })).toBe('Europe/Paris');
    expect(ciTimeZoneValue({ timeZone: ':/etc/localtime' })).toBeNull();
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
      {
        name: 'TZ',
        value: 'UTC',
        source: 'timeZone',
        current: null,
        browserOption: { key: 'timezoneId', value: 'UTC' },
        setBy: [],
      },
      {
        name: 'LANG',
        value: 'C.UTF-8',
        source: 'LANG',
        current: null,
        browserOption: { key: 'locale', value: 'en-US' },
        setBy: [],
      },
    ]);
  });

  it('names the environments whose own run variables set it over the project’s', () => {
    const offers = ciRunVariableOffers(
      ciRunner,
      [],
      [
        { name: 'Staging', runVariables: [{ name: 'TZ', value: 'Europe/Paris' }] },
        { name: 'Local', runVariables: [{ name: 'LC_ALL', value: 'fr_FR.UTF-8' }] },
        { name: 'CI', runVariables: [] },
      ],
    );
    expect(offers.map((offer) => [offer.name, offer.setBy])).toEqual([
      ['TZ', ['Staging']],
      ['LANG', ['Local']],
    ]);
  });

  it('offers no time zone that is not spelled as the tz database spells it', () => {
    for (const tzVariable of ['utc', 'europe/paris', 'EUROPE/PARIS', '+01:00', ':/etc/localtime']) {
      expect(ciTimeZoneValue({ timeZone: null, tzVariable })).toBeNull();
    }
    expect(ciTimeZoneValue({ timeZone: null, tzVariable: 'Etc/UTC' })).toBe('Etc/UTC');
    expect(ciTimeZoneValue({ timeZone: null, tzVariable: 'America/Argentina/Buenos_Aires' })).toBe(
      'America/Argentina/Buenos_Aires',
    );
  });

  it('offers nothing the project’s run variables already hold, and names what they hold instead', () => {
    const offers = ciRunVariableOffers(ciRunner, [
      { name: 'TZ', value: 'UTC' },
      { name: 'LANG', value: 'fr_FR.UTF-8' },
    ]);
    expect(offers.map((offer) => [offer.name, offer.current])).toEqual([['LANG', 'fr_FR.UTF-8']]);
  });

  it('offers no LANG while the project’s run variables set LC_ALL, which wins over it', () => {
    const offers = ciRunVariableOffers(ciRunner, [{ name: 'LC_ALL', value: 'fr_FR.UTF-8' }]);
    expect(offers.map((offer) => offer.name)).toEqual(['TZ']);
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

  it('offers CI’s value beside a suspect only when CI’s runner ran in the value the failures share', () => {
    const [timeZone, lang] = ciRunVariableOffers(ciRunner, []);
    expect(suspectRunVariable('environment:runnerTimeZone:UTC')).toEqual({ name: 'TZ', value: 'UTC' });
    expect(suspectRunVariable('environment:runnerLocale:en-US')).toEqual({ name: 'LANG', value: 'en-US' });
    expect(suspectRunVariable('slow-route:GET /api/cart')).toBeNull();
    expect(offerMatchesSuspect(timeZone!, 'UTC')).toBe(true);
    expect(offerMatchesSuspect(lang!, 'en-US')).toBe(true);
    // The failures share Europe/Paris and the passes UTC: CI's UTC is not what the failures share.
    expect(offerMatchesSuspect(timeZone!, 'Europe/Paris')).toBe(false);
    expect(offerMatchesSuspect(lang!, 'fr-FR')).toBe(false);
  });
});
