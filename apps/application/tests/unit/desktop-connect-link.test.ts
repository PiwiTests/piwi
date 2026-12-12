import { describe, expect, test } from 'vitest';
import { connectLinkInstance } from '../../app/utils/desktop-connect-link';

describe('connectLinkInstance', () => {
  test('reads an http or https origin, as the origin writes it', () => {
    expect(connectLinkInstance('https://piwi.acme.com')).toBe('https://piwi.acme.com');
    expect(connectLinkInstance('https://Piwi.Acme.com:443/')).toBe('https://piwi.acme.com');
    expect(connectLinkInstance('http://10.0.0.7:7494')).toBe('http://10.0.0.7:7494');
  });

  test('reads nothing else', () => {
    for (const value of [
      undefined,
      null,
      ['https://piwi.acme.com'],
      '',
      'piwi.acme.com',
      'javascript:alert(1)',
      'file:///etc/passwd',
      'ftp://piwi.acme.com',
      'https://dana:secret@piwi.acme.com',
      'https://dana@piwi.acme.com',
      'https://piwi.acme.com/settings',
      'https://piwi.acme.com/?next=/x',
      'https://piwi.acme.com#x',
      'https://piwi.acme.com#',
      ' https://piwi.acme.com',
      `https://${'a'.repeat(500)}.com`,
    ]) {
      expect(connectLinkInstance(value), String(value)).toBeNull();
    }
  });
});
