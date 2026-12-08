import { describe, expect, test } from 'vitest';
import { HIDDEN_VALUE } from '@piwitests/core/mask';
import { maskBodyText } from '../../server/utils/trace-insights';

/** A body as the request list shows it: masked and cut at 2,000 characters. */
const shown = (body: string, mimeType?: string) => maskBodyText(body, 2000, mimeType).content;

function multipart(parts: string[], eol = '\r\n', boundary = 'B'): string {
  return [...parts.flatMap((part) => [`--${boundary}`, part]), `--${boundary}--`].join(eol);
}

describe('the credentials a request body holds', () => {
  test("a form's field named like one once its name is decoded, the body's own encoding kept", () => {
    const form =
      'authenticity_token=abc&user%5Bemail%5D=a%40b.c&user%5Bpassword%5D=hunter2' +
      '&user%5Bpassword_confirmation%5D=hunter2&commit=Log+in';
    const masked = shown(form, 'application/x-www-form-urlencoded');
    expect(masked).not.toContain('hunter2');
    expect(masked).toContain('user%5Bemail%5D=a%40b.c');
    expect(masked).toContain(`user%5Bpassword%5D=${HIDDEN_VALUE}`);
    expect(masked).toContain('commit=Log+in');
  });

  test("a form's fields on any line, the first one included, whatever the content type", () => {
    expect(shown('\npassword=hunter2', 'application/x-www-form-urlencoded')).toBe(`\npassword=${HIDDEN_VALUE}`);
    expect(shown('password=hunter2\r\nuser=ada')).toBe(`password=${HIDDEN_VALUE}\r\nuser=ada`);
    expect(shown('password=hunter2&user=ada', 'text/plain')).toBe(`password=${HIDDEN_VALUE}&user=ada`);
  });

  test('a multipart part named like one, split on the boundary alone, a value that starts with -- included', () => {
    const body = multipart([
      'Content-Disposition: form-data; name="password"\r\n\r\n--hunter2\r\nsecond line',
      'Content-Disposition: form-data; name="user"\r\n\r\nada',
    ]);
    const masked = shown(body, 'multipart/form-data; boundary=B');
    expect(masked).not.toContain('hunter2');
    expect(masked).not.toContain('second line');
    expect(masked).toContain('name="user"\r\n\r\nada\r\n');
  });

  test('a multipart part that holds an OpenPGP private key, whole', () => {
    const key = [
      '-----BEGIN PGP PRIVATE KEY BLOCK-----',
      '',
      'lQOYBF1x2ZQBCAC7secretpart',
      '-----END PGP PRIVATE KEY BLOCK-----',
      'trailing',
    ].join('\r\n');
    const body = multipart([`Content-Disposition: form-data; name="private_key"\r\n\r\n${key}`]);
    const masked = shown(body, 'multipart/form-data; boundary="B"');
    expect(masked).not.toMatch(/secretpart|trailing/);
    expect(shown(`note\n${key}`)).not.toContain('secretpart');
  });

  test("a multipart part's name read from its Content-Disposition parameters, however the header is written", () => {
    const headers = [
      'Content-Disposition: form-data; foo="bar"; name="password"',
      'Content-Disposition: form-data; filename="a.txt"; name="api_key"',
      'Content-Disposition: form-data; name=password',
      "Content-Disposition: form-data; name='password'",
      "Content-Disposition: form-data; name*=UTF-8''password",
      'Content-Disposition: form-data;\r\n name="password"',
      'Content-Disposition : form-data; name="password"',
      ' Content-Disposition: form-data; name="password"',
    ];
    for (const header of headers) {
      const body = multipart([`${header}\r\n\r\nhunter2`]);
      expect(shown(body, 'multipart/form-data; boundary=B'), header).not.toContain('hunter2');
      expect(shown(body), `${header}, its boundary read from the first line`).not.toContain('hunter2');
    }
    const crOnly = multipart(['Content-Disposition: form-data; name="password"\r\rhunter2'], '\r');
    expect(shown(crOnly, 'multipart/form-data; boundary=B')).not.toContain('hunter2');
    const kept = multipart(['Content-Disposition: form-data; name="filename"; filename="password.txt"\r\n\r\nhello']);
    expect(shown(kept, 'multipart/form-data; boundary=B')).toContain('hello');
  });

  test("a GraphQL query's block string and an escaped quote inside a JSON body's query", () => {
    expect(shown('mutation { login(password: """hunter2""") }', 'application/graphql')).toBe(
      `mutation { login(password: """${HIDDEN_VALUE}""") }`,
    );
    expect(shown('mutation { login(password: """\nhunter2\nmore\n""", user: "ada") }')).toBe(
      `mutation { login(password: """${HIDDEN_VALUE}""", user: "ada") }`,
    );
    const escaped = JSON.stringify({ query: 'mutation { login(password: "hun\\"ter2", user: "ada") }' });
    const masked = shown(escaped, 'application/json');
    expect(masked).not.toMatch(/hun|ter2/);
    expect(masked).toContain('user: \\"ada\\"');
  });

  test('a JSON field escaped inside a JSON string', () => {
    const masked = shown(
      '{"payload":"{\\"password\\":\\"hun\\\\\\"ter2\\",\\"user\\":\\"ada\\"}"}',
      'application/json',
    );
    expect(masked).not.toMatch(/hun|ter2/);
    expect(masked).toContain('\\"user\\":\\"ada\\"');
  });

  test('a JSON field that holds a number, an array or an object', () => {
    expect(shown('{"otp":123456}')).toBe(`{"otp":"${HIDDEN_VALUE}"}`);
    expect(shown('{"password":["hunter2"]}')).toBe(`{"password":"${HIDDEN_VALUE}"}`);
    expect(shown('{"credentials":{"user":"ada","pw":"hunter2"}}')).toBe(`{"credentials":"${HIDDEN_VALUE}"}`);
  });

  test('the value the cut leaves open, hidden to the end, never its start', () => {
    const cut = (body: string) => maskBodyText(body, 40).content;
    const tail = 'x'.repeat(5000);
    expect(cut(`{"user":"ada","password":"correct horse ${tail}"}`)).toBe(`{"user":"ada","password":"${HIDDEN_VALUE}`);
    expect(cut(`{"q":"{\\"user\\":\\"ada\\",\\"token\\":\\"correct ${tail}\\"}"}`)).not.toContain('correct');
    expect(cut(`mutation { login(user: "ada", password: "correct ${tail}") }`)).not.toContain('correct');
    expect(cut(`mutation { login(password: """correct\n${tail}""") }`)).not.toContain('correct');
    expect(cut(`{"user":"ada","note":"open ${tail}"}`)).toContain('"note":"open xx');
  });
});
