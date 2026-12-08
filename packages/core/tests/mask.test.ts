import { describe, expect, test } from 'vitest';
import {
  CUT_MARK,
  HIDDEN_VALUE,
  cutText,
  hideKnownValues,
  knownValuesHider,
  hideSecretsInText,
  hideSecretsInUrl,
  hideTypedText,
  hideSecretsInError,
  hideSecretsInLog,
  hideSecretsInOutput,
  hideSecretShapes,
  holdsPersonalData,
  isSecretLocator,
  isSecretAutocomplete,
  isSecretName,
  isSecretValue,
  maskAriaSnapshot,
  maskUrlFragment,
  SECRET_SHAPE_STARTS,
  withoutFieldSecrets,
} from '../src/mask';
import { extractErrorSignature } from '../src/error-signature';

/** A value in a provider's shape, built from parts so no scanner reads it as a live key. */
const shaped = (...parts: string[]) => parts.join('');

describe('maskUrlFragment', () => {
  test('masks the credentials of an OAuth implicit flow or a magic link', () => {
    expect(maskUrlFragment('#access_token=ya29.a0AfH6SM&token_type=Bearer&expires_in=3599')).toBe(
      '#access_token=[masked]&token_type=[masked]&expires_in=3599',
    );
    expect(maskUrlFragment('#/callback?code=4/0AY0e-g7&state=xyz')).toBe('#/callback?code=[masked]&state=xyz');
    expect(maskUrlFragment('#refresh=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl')).toBe(
      '#refresh=[masked-token]',
    );
  });

  test('keeps a route-like fragment, masking a token-shaped part of it', () => {
    expect(maskUrlFragment('#/cart/12')).toBe('#/cart/12');
    expect(maskUrlFragment('#section-2')).toBe('#section-2');
    expect(maskUrlFragment('#/reset/0123456789abcdef0123456789abcdef')).toBe('#/reset/[masked-hex]');
    expect(maskUrlFragment('#/list?page=2&sort=name')).toBe('#/list?page=2&sort=name');
  });
});

describe('the credentials a mock, a list or a snapshot hides', () => {
  test('are named by a word of a credential, in any spelling', () => {
    for (const name of [
      'password',
      'pwd',
      'accessToken',
      'refresh_token',
      'api-key',
      'apiKeys',
      'X-Amz-Signature',
      'sig',
      'passcode',
      'jsessionid',
    ]) {
      expect(isSecretName(name), name).toBe(true);
    }
    for (const name of [
      'sessionId',
      'Cookie',
      'client_secret',
      'jwt',
      'csrfToken',
      'code',
      'PIN',
      'X-Amz-Credential',
    ]) {
      expect(isSecretName(name), name).toBe(true);
    }
    for (const name of ['author', 'authorId', 'keyboard', 'monkey', 'countryCode', 'passport', 'sku', 'zip']) {
      expect(isSecretName(name), name).toBe(false);
    }
  });

  test('are shaped like a token, a key a service gives or a random string', () => {
    for (const value of [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl',
      'Bearer abcdefghijklmnop',
      ['sk', 'test', '4eC39HqLyjWDarjtT1zdp7dc'].join('_'),
      'AKIAIOSFODNN7EXAMPLE',
      'AIzaSyD-abcdefghijklmnopqrstuvwxyz12345',
      'gho_abcdefghijklmnopqrstuvwxyz0123456789',
      'xoxp-1234-5678-abcdefghij',
      // A random token of 40 characters or more, its letters in runs of one case as long as chance makes them.
      'sk8Hd92jfKs0dLq3mZx7Pw1VbN4tRy6cUe5oQ2wXz9Lm',
      'Qx7mbDKzpTrwhJnvNa3sFmqlewyR4uC8ePpGbKdA0vTTyxmQoLn2cW5hgZiUfk9RsB1JeYV6',
      shaped('sk-proj-', 'Sh1pab2-4fRG0leYtAzKkIi0IXT6lWbbYVUyNJ_g2_6XDO6lT3BlbkFJ'),
      shaped('glpat-', '13ArbE5nyBCIwhIbdl4c'),
      shaped('SK', '138277218d9c8f6bca66dcc5ad1d8bab'),
      shaped('whsec_', 'xH7SfQmcPoiKLEayfbetrIRvfBevNwCb'),
      shaped('npm_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
      'Basic dXNlcjpwYXNzd29yZA==',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7\n-----END PRIVATE KEY-----',
    ]) {
      expect(isSecretValue(value), value).toBe(true);
    }
    for (const value of [
      '550e8400-e29b-41d4-a716-446655440000',
      '8f14e45fceea167a5a36dedd4bea2543',
      // A git SHA, a SHA-256: hashes, kept.
      'c31cdf852a287e61fcc71852717ba5d999b8cfb3',
      '262728b02ec7f28e57e7b9097eb399f273599b963374d4b47dee0ee5b232dff0',
      'ThisIsAVeryLongCamelCaseIdentifierName123',
      'Mozilla5WindowsNT10Win64x64AppleWebKit537',
      'AbstractSingletonProxyFactoryBean2Impl123',
      // An id shorter than a random token, as a Drive file's, and base64 that encodes text, as a cursor.
      '1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2',
      'sk8Hd92jfKs0dLq3mZx7Pw1VbN4tRy6cUe5o',
      'eyJpZCI6MTIzNDUsInRzIjoxNjk1ODIwODAwfQ==',
      'eyJjdXJzb3IiOnsiaWQiOjEyMzQ1NiwidHMiOjE2OTU4MjA4MDAsImRpciI6Im5leHQiLCJrIjoiYWJjZGVmIn19',
      'how-to-write-better-tests-with-playwright-2024',
      'Basic information',
      'sk-button-primary-large-wide-rounded',
      'hello',
    ]) {
      expect(isSecretValue(value), value).toBe(false);
    }
  });

  test('find a random token of any length, its letters running in one case as chance makes them', () => {
    // A long token holds runs of six letters of one case by chance: still a token.
    const long = 'aB3dEfGhIjK'.repeat(4) + 'abcdefgXYZ' + 'Qr7sTuV9wXyZ'.repeat(30);
    expect(isSecretValue(long)).toBe(true);
    expect(hideSecretsInText(`{"x":"${long}"}`)).toBe(`{"x":"${HIDDEN_VALUE}"}`);
  });

  test('are hidden in a text: a query value named or shaped like one, a URL password, a token anywhere', () => {
    const count = { n: 0 };
    expect(
      hideSecretsInText(
        'go to https://shop.test/reset?token=abc123&lang=en or https://ada:pw@shop.test/ with Bearer abcdefghijklmnop',
        count,
      ),
    ).toBe(
      `go to https://shop.test/reset?token=${HIDDEN_VALUE}&lang=en or https://ada:${HIDDEN_VALUE}@shop.test/ with ${HIDDEN_VALUE}`,
    );
    expect(count.n).toBe(3);
    expect(hideSecretsInText('/b?q=AKIAIOSFODNN7EXAMPLE&page=2')).toBe(`/b?q=${HIDDEN_VALUE}&page=2`);
    expect(hideSecretsInText('/list?page=2&sort=name')).toBe('/list?page=2&sort=name');
  });

  test('are hidden in a text by the shape of a header, a cookie, a key block or a JSON field', () => {
    const basic = 'Basic dXNlcjpwYXNzd29yZA==';
    expect(hideSecretsInText(basic)).toBe(HIDDEN_VALUE);
    expect(hideSecretsInText(`Authorization: ${basic}`)).toBe(`Authorization: ${HIDDEN_VALUE}`);
    expect(hideSecretsInText('Basic information about the cart')).toBe('Basic information about the cart');
    expect(
      hideSecretsInText(
        'key:\n-----BEGIN RSA PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\nggSjAgEAAoIBAQC7\n-----END RSA PRIVATE KEY-----\ndone',
      ),
    ).toBe(`key:\n${HIDDEN_VALUE}\ndone`);
    expect(hideSecretsInText('-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkq\nAASCBKcw')).toBe(HIDDEN_VALUE);
    expect(hideSecretsInText('Set-Cookie: sid=s%3Awc5WqfBGH1; Path=/; HttpOnly')).toBe(
      `Set-Cookie: sid=${HIDDEN_VALUE}; Path=/; HttpOnly`,
    );
    expect(hideSecretsInText('Cookie: theme=dark; sid=abc123')).toBe(
      `Cookie: theme=${HIDDEN_VALUE}; sid=${HIDDEN_VALUE}`,
    );
    // JSON written as text (behind a prefix, or nested too deep to read): a field named like a credential.
    expect(hideSecretsInText(`)]}'\n{"password":"hunter2","user":"ada","apiKey":"k-1"}`)).toBe(
      `)]}'\n{"password":"${HIDDEN_VALUE}","user":"ada","apiKey":"${HIDDEN_VALUE}"}`,
    );
    for (const value of [
      shaped('sk-proj-', 'Sh1pab2-4fRG0leYtAzKkIi0IXT6lWbbYVUyNJ_g2_6XDO6lT3BlbkFJ'),
      shaped('glpat-', '13ArbE5nyBCIwhIbdl4c'),
      shaped('SK', '138277218d9c8f6bca66dcc5ad1d8bab'),
    ]) {
      expect(hideSecretsInText(`the key ${value} works`), value).toBe(`the key ${HIDDEN_VALUE} works`);
    }
  });

  test('are hidden in a JSON field that holds a number, an array or an object, a short number kept', () => {
    expect(hideSecretsInText('{"otp":123456,"status":200}')).toBe(`{"otp":"${HIDDEN_VALUE}","status":200}`);
    expect(hideSecretsInText('{"code":404,"message":"Not found"}')).toBe('{"code":404,"message":"Not found"}');
    expect(hideSecretsInText('{"password":["hunter2"],"user":"ada"}')).toBe(
      `{"password":"${HIDDEN_VALUE}","user":"ada"}`,
    );
    expect(hideSecretsInText('{"credentials":{"user":"ada","pw":"hun}ter2"},"next":1}')).toBe(
      `{"credentials":"${HIDDEN_VALUE}","next":1}`,
    );
    expect(hideSecretsInText('{"user":"ada","tokens":[{"id":1,"value":"abc')).toBe(
      `{"user":"ada","tokens":"${HIDDEN_VALUE}"`,
    );
  });

  test("are hidden in a form's field named like one once its name is decoded, the body's own spelling kept", () => {
    const form =
      'authenticity_token=abc&user%5Bemail%5D=a%40b.c&user%5Bpassword%5D=hunter2' +
      '&user%5Bpassword_confirmation%5D=hunter2&commit=Log+in';
    expect(hideSecretsInText(`&${form}`).slice(1)).toBe(
      `authenticity_token=${HIDDEN_VALUE}&user%5Bemail%5D=a%40b.c&user%5Bpassword%5D=${HIDDEN_VALUE}` +
        `&user%5Bpassword_confirmation%5D=${HIDDEN_VALUE}&commit=Log+in`,
    );
    expect(hideSecretsInUrl('https://app.test/login?user+password=x&q=a')).toBe(
      `https://app.test/login?user+password=${HIDDEN_VALUE}&q=a`,
    );
  });

  test('are hidden in an OpenPGP private key block, whole, or to the end of its lines when it was cut', () => {
    const armor = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nVersion: GnuPG v2\n\nlQOYBF1x2ZQBCAC7\n=abcd\n';
    expect(hideSecretsInText(`key:\n${armor}-----END PGP PRIVATE KEY BLOCK-----\ndone`)).toBe(
      `key:\n${HIDDEN_VALUE}\ndone`,
    );
    expect(hideSecretsInText(`key:\n${armor}`)).toBe(`key:\n${HIDDEN_VALUE}\n`);
  });

  test('are hidden by the shape of a key or a token Piwi issues, and behind a color code', () => {
    const hex = 'a3'.repeat(32);
    const piwi = [
      shaped('pd_', hex),
      shaped('pdc_', hex),
      shaped('pda_', hex),
      shaped('pdo_', hex),
      shaped('pdr_', hex),
      shaped('mcps_', hex),
      shaped('psl_', hex),
      shaped('pwt_', hex),
      shaped('pdl_', 'q3Zx-7_Lm0aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'),
    ];
    for (const value of piwi) {
      expect(isSecretValue(value), value).toBe(true);
      expect(hideSecretsInText(`PIWI_API_KEY=${value} npx playwright test`), value).toBe(
        `PIWI_API_KEY=${HIDDEN_VALUE} npx playwright test`,
      );
    }
    // An id or a name that only starts like one stays.
    for (const value of ['pd_report', 'psl_ab12', shaped('mcpc_', hex.slice(0, 32)), 'xpd_' + hex]) {
      expect(hideSecretsInText(`see ${value}`), value).toBe(`see ${value}`);
    }
    const stripe = shaped('sk_live_', '4eC39HqLyjWDarjtT1zdp7dc');
    expect(hideSecretsInText(`key \u001b[32m${stripe}\u001b[39m set`)).toBe(
      `key \u001b[32m${HIDDEN_VALUE}\u001b[39m set`,
    );
    expect(hideSecretsInText(`\u001b[1m${shaped('pd_', hex)}`)).toBe(`\u001b[1m${HIDDEN_VALUE}`);
  });

  test('are hidden by their shape alone, and each starts with what a store looks for', () => {
    const hex = 'a3'.repeat(32);
    // One of each shape.
    const examples = [
      shaped('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxIn0', '.', 'c2lnbmF0dXJl'),
      'bearer abcdefghijklmnop',
      shaped('rk_test_', '4eC39HqLyjWDarjtT1zdp7dc'),
      shaped('whsec_', 'MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw'),
      shaped('sk-proj-', 'Sh1pab2-4fRG0leYtAzKkIi0IXT6lWbbYVUyNJ_g2_6XDO6lT3BlbkFJ'),
      shaped('glpat-', '13ArbE5nyBCIwhIbdl4c'),
      shaped('npm_', 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'),
      shaped('SK', '138277218d9c8f6bca66dcc5ad1d8bab'),
      shaped('AKIA', 'IOSFODNN7EXAMPLE'),
      shaped('AIza', 'SyD-9tSrke72PouQMnMX-a7eZSW0jkFMBWY'),
      shaped('ghs_', '16C7e42F292c6912E7710c838347Ae178B4a'),
      shaped('github_pat_', '11ABCDEFG0123456789_abcdefghij'),
      shaped('xoxp-', '1234567890-abcdef'),
      shaped('mcps_', hex),
      shaped('pdl_', 'q3Zx-7_Lm0aBcDeFgHiJkLmNoPqRsTuVwXyZ012345'),
    ];
    const holdsStart = (text: string) =>
      SECRET_SHAPE_STARTS.some(({ start, anyCase }) =>
        anyCase ? text.toLowerCase().includes(start.toLowerCase()) : text.includes(start),
      );
    for (const value of examples) {
      const count = { n: 0 };
      expect(hideSecretShapes(`got ${value}, then \u001b[2m${value}`, count), value).toBe(
        `got ${HIDDEN_VALUE}, then \u001b[2m${HIDDEN_VALUE}`,
      );
      expect(count.n, value).toBe(2);
      expect(holdsStart(value), value).toBe(true);
    }
    // A name or a query value is left to the other rules of a text.
    const named = 'see https://shop.test/reset?token=abc123 and {"password":"hunter2"}';
    expect(hideSecretShapes(named)).toBe(named);
  });

  test('are hidden in a program’s output by the name it gives a value, quoted or after `=`', () => {
    const output = [
      "{ username: 'admin', password: 'Hunter2!pass' }",
      "{ 'api-key': \"k3y-v4lue\", authToken: `t0k-3n`, code: 'ECONNREFUSED' }",
      'PASSWORD=Hunter2!pass DB_PASS="s3 cret" HOME=/root',
      'npx run --auth-token=abc123 --retries=2',
      "{ dbPassword: \u001b[32m'Hunter2!pass'\u001b[39m }",
      'Session: started for user admin, key=checkout',
    ].join('\n');
    const hidden = hideSecretsInOutput(output);
    expect(hidden).not.toMatch(/Hunter2|k3y-v4lue|t0k-3n|s3 cret|abc123/);
    expect(hidden.split('\n')).toEqual([
      `{ username: 'admin', password: '${HIDDEN_VALUE}' }`,
      `{ 'api-key': "${HIDDEN_VALUE}", authToken: \`${HIDDEN_VALUE}\`, code: 'ECONNREFUSED' }`,
      `PASSWORD=${HIDDEN_VALUE} DB_PASS="${HIDDEN_VALUE}" HOME=/root`,
      `npx run --auth-token=${HIDDEN_VALUE} --retries=2`,
      `{ dbPassword: \u001b[32m'${HIDDEN_VALUE}'\u001b[39m }`,
      `Session: started for user admin, key=${HIDDEN_VALUE}`,
    ]);
    expect(hideSecretsInOutput(hidden)).toBe(hidden);
    // A URL keeps the parameters after a credential's.
    expect(hideSecretsInOutput('GET /reset?token=abc123&lang=en')).toBe(`GET /reset?token=${HIDDEN_VALUE}&lang=en`);
  });

  test('take a time linear in the length of a program’s output', () => {
    const started = Date.now();
    hideSecretsInOutput(`password: '${'a'.repeat(200_000)}`);
    hideSecretsInOutput(`${"token: 'a ".repeat(20_000)}`);
    hideSecretsInOutput(`${'TOKEN='.repeat(40_000)}`);
    hideSecretsInOutput(`${'\u001b[32m'.repeat(40_000)}m`);
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test('are hidden in a URL part by part, its host and its ids kept', () => {
    const count = { n: 0 };
    expect(hideSecretsInUrl('https://ada:pw@shop.test:8443/a?token=abc;lang=en#access_token=xyz&state=1', count)).toBe(
      `https://ada:${HIDDEN_VALUE}@shop.test:8443/a?token=${HIDDEN_VALUE};lang=en#access_token=${HIDDEN_VALUE}&state=1`,
    );
    expect(count.n).toBe(3);
    // The value after a `;` is a parameter of its own.
    expect(hideSecretsInText('https://x.test/a?lang=en;token=s3cr3tvalue')).toBe(
      `https://x.test/a?lang=en;token=${HIDDEN_VALUE}`,
    );
    expect(hideSecretsInText('https://x.test/cb#access_token=s3cr3tvalue&state=1')).toBe(
      `https://x.test/cb#access_token=${HIDDEN_VALUE}&state=1`,
    );
    expect(hideSecretsInUrl('/cart;jsessionid=A1B2C3D4/items')).toBe(`/cart;jsessionid=${HIDDEN_VALUE}/items`);
    // Ordinary ids stay, in the path and the query, and the host is never read as a token.
    for (const url of [
      'https://www.googleapis.com/drive/v3/files/1aB2cD3eF4gH5iJ6kL7mN8oP9qR0sT1uV2',
      'https://api.shop.test/v2/items/Ab3x/Cd4y/Ef5z/Gh6w/Ij7v/Kl8u',
      'https://api.shop.test/orders/550e8400-e29b-41d4-a716-446655440000/lines/42?page=2',
      'https://git.shop.test/repo/commit/c31cdf852a287e61fcc71852717ba5d999b8cfb3',
      'https://shop.test/blog/how-to-write-better-tests-with-playwright-2024',
      'https://api.shop.test/graphql?after=YXJyYXljb25uZWN0aW9uOjEwMA==',
      '#/cart/12',
    ]) {
      expect(hideSecretsInUrl(url), url).toBe(url);
      expect(hideSecretsInText(`see ${url} now`), url).toBe(`see ${url} now`);
    }
    // A path segment shaped like a credential, alone.
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl';
    expect(hideSecretsInUrl(`https://api.shop.test/reset/${jwt}/confirm`)).toBe(
      `https://api.shop.test/reset/${HIDDEN_VALUE}/confirm`,
    );
  });

  test('are hidden in a URL in prose, the punctuation that ends it kept', () => {
    expect(hideSecretsInText('(see https://x.test/?token=abc123)')).toBe(`(see https://x.test/?token=${HIDDEN_VALUE})`);
    expect(hideSecretsInText('((see https://x.test/a_(b)?token=abc123)).')).toBe(
      `((see https://x.test/a_(b)?token=${HIDDEN_VALUE})).`,
    );
    expect(hideSecretsInText('see https://x.test/?token=abc123.')).toBe(`see https://x.test/?token=${HIDDEN_VALUE}.`);
    for (const end of [',', ';', ':', '!', '?', ']', '),', '...']) {
      expect(hideSecretsInText(`see https://x.test/?token=abc123${end} then`), end).toBe(
        `see https://x.test/?token=${HIDDEN_VALUE}${end} then`,
      );
    }
    // A parenthesis or a bracket the URL opened is its own.
    expect(hideSecretsInText('see https://x.test/wiki/Foo_(bar)?token=abc123')).toBe(
      `see https://x.test/wiki/Foo_(bar)?token=${HIDDEN_VALUE}`,
    );
    expect(hideSecretsInText('(see https://x.test/wiki/Foo_(bar))')).toBe('(see https://x.test/wiki/Foo_(bar))');
    expect(hideSecretsInText('at http://[::1]/a')).toBe('at http://[::1]/a');
  });

  test('take the autocomplete tokens of a field that holds a secret', () => {
    for (const value of ['current-password', 'section-a one-time-code', 'cc-number', 'billing CC-CSC']) {
      expect(isSecretAutocomplete(value), value).toBe(true);
    }
    for (const value of ['email', 'cc-name', '', null, undefined]) expect(isSecretAutocomplete(value)).toBe(false);
  });

  test('tell an email address or a phone number from a date or an amount', () => {
    for (const text of ['ada@shop.test', '+33 6 12 34 56 78', '(555) 123-4567', '{"phone": "x"}', 'email=a']) {
      expect(holdsPersonalData(text), text).toBe(true);
    }
    for (const text of ['2026-10-27', '1234.5678', '{"total": 40}', 'order 12-34-56']) {
      expect(holdsPersonalData(text), text).toBe(false);
    }
  });
});

describe('the text a fill, a typing or an insert types', () => {
  test('goes from the titles Playwright gives the step and the call, the verb and the locator kept', () => {
    // As Playwright 1.64 titles them: the runner's step, then the call with the locator it appends.
    expect(hideTypedText('Fill "S3cr3t!Passw0rd"')).toBe(`Fill "${HIDDEN_VALUE}"`);
    expect(hideTypedText(`Fill "S3cr3t!Passw0rd" getByLabel('Password')`)).toBe(
      `Fill "${HIDDEN_VALUE}" getByLabel('Password')`,
    );
    expect(hideTypedText('Type "abc"')).toBe(`Type "${HIDDEN_VALUE}"`);
    expect(hideTypedText('Insert "typed text"')).toBe(`Insert "${HIDDEN_VALUE}"`);
    expect(hideTypedText('Fill ""')).toBe(`Fill "${HIDDEN_VALUE}"`);
  });

  test('goes whole when it holds quotes, or when the title was cut short', () => {
    expect(hideTypedText('Fill "say "hi" now"')).toBe(`Fill "${HIDDEN_VALUE}"`);
    expect(hideTypedText(`Fill "a" b" getByLabel('Note')`)).toBe(`Fill "${HIDDEN_VALUE}" getByLabel('Note')`);
    expect(hideTypedText('Fill "a long secret cut')).toBe(`Fill "${HIDDEN_VALUE}"`);
  });

  test('ends before a locator that holds a quote and a space, which stays whole', () => {
    for (const locator of [
      `getByRole('textbox', { name: "Card \\"main\\" number" })`,
      `getByRole('textbox', { name: 'Card "main" number' })`,
      `locator('form[name="pay"] input')`,
    ]) {
      expect(hideTypedText(`Fill "4242 4242" ${locator}`), locator).toBe(`Fill "${HIDDEN_VALUE}" ${locator}`);
    }
  });

  test('goes whole when it holds a quote, a space and a locator of its own', () => {
    expect(hideTypedText(`Fill "abc" getByLabel('x')" getByLabel('Password')`)).toBe(
      `Fill "${HIDDEN_VALUE}" getByLabel('Password')`,
    );
    const locator = `getByRole('textbox', { name: 'Card "main" number' })`;
    expect(hideTypedText(`Fill "4242" getByLabel('x')" 4242" ${locator}`)).toBe(`Fill "${HIDDEN_VALUE}" ${locator}`);
  });

  test('reads a long title in time that grows with its length, not its square', () => {
    // Every `" ` starts a locator that never closes: each one read to the end would take seconds.
    const title = `Fill "${'getByText(/[" '.repeat(20_000)}`;
    const started = performance.now();
    expect(hideTypedText(title).startsWith(`Fill "${HIDDEN_VALUE}"`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  test('runs to the last quote and space before a describe() label or a locator cut short', () => {
    expect(hideTypedText('Fill "4242 4242" Card number')).toBe(`Fill "${HIDDEN_VALUE}" Card number`);
    expect(hideTypedText('Fill "4242 4242" the "main" card')).toBe(`Fill "${HIDDEN_VALUE}" card`);
    expect(hideTypedText(`Fill "4242 4242" getByRole('textbox', { name: 'Card numb…`)).toBe(
      `Fill "${HIDDEN_VALUE}" getByRole('textbox', { name: 'Card numb…`,
    );
    expect(hideTypedText(`Fill "4242 4242" getByRole('textbox', { name: 'Card "main" numb…`)).toBe(
      `Fill "${HIDDEN_VALUE}" numb…`,
    );
  });

  test('leaves every other title as it is', () => {
    for (const title of [
      'Press "Enter"',
      'Click',
      `Click getByRole('button', { name: 'Fill "x"' })`,
      'Expect "toHaveValue"',
      'Fill the form',
    ]) {
      expect(hideTypedText(title), title).toBe(title);
    }
  });

  test('goes from the call log, in a call and in the "Call log" of its error, colored or not', () => {
    const error = [
      'locator.fill: Timeout 1500ms exceeded.',
      'Call log:',
      "  - waiting for getByLabel('Password')",
      '    - locator resolved to <input readonly id="p" type="password"/>',
      '  - fill("S3cr3t!Passw0rd")',
      '  - attempting fill action',
    ].join('\n');
    const hidden = hideSecretsInLog(error);
    expect(hidden).not.toContain('S3cr3t');
    expect(hidden).toContain(`  - fill("${HIDDEN_VALUE}")`);
    expect(hidden).toContain("waiting for getByLabel('Password')");
    expect(hideSecretsInLog('elementHandle.type("abc")')).toBe(`elementHandle.type("${HIDDEN_VALUE}")`);
    expect(hideSecretsInLog('\u001b[2m  - fill("x")\u001b[22m')).toBe(`\u001b[2m  - fill("${HIDDEN_VALUE}")\u001b[22m`);
    // Playwright writes the text as it is: quotes, a parenthesis and line breaks in it go too.
    expect(hideSecretsInLog('  - fill("a ") b")\n  - attempting fill action')).toBe(
      `  - fill("${HIDDEN_VALUE}")\n  - attempting fill action`,
    );
    expect(hideSecretsInLog('  - fill("line one\nline two")\n  - done')).toBe(`  - fill("${HIDDEN_VALUE}")\n  - done`);
    expect(hideSecretsInLog("waiting for locator('#fill')")).toBe("waiting for locator('#fill')");
  });

  test('goes to the end of the text when the call was cut before its end', () => {
    expect(hideSecretsInLog(`  - fill("${'S'.repeat(700)}`)).toBe(`  - fill("${HIDDEN_VALUE}")`);
    expect(hideSecretsInLog('  - type("abc')).toBe(`  - type("${HIDDEN_VALUE}")`);
  });

  test('takes a time linear in the length of the text, for a call never closed too', () => {
    const started = Date.now();
    hideSecretsInLog('fill("x '.repeat(100_000));
    hideSecretsInLog('fill("x")\n'.repeat(100_000));
    hideSecretsInLog(`waiting for a${' '.repeat(200_000)}b`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('the other secrets of a call log', () => {
  // As Playwright 1.64 writes a toHaveValue that timed out on a password field.
  const assertion = [
    'Error: expect(locator).toHaveValue(expected) failed',
    '',
    "Locator:  getByLabel('Password')",
    'Expected: \u001b[32m"S3cr3t!Passw0rd"\u001b[39m',
    'Received: \u001b[31m"S3cr3t!Passw0r"\u001b[39m',
    'Timeout:  5000ms',
    '',
    'Call log:',
    "\u001b[2m  - waiting for getByLabel('Password')\u001b[22m",
    '\u001b[2m      - unexpected value "S3cr3t!Passw0r"\u001b[22m',
  ].join('\n');

  test('an assertion’s values go when its locator names a field that holds a secret, colors kept', () => {
    const hidden = hideSecretsInLog(assertion);
    expect(hidden).not.toMatch(/S3cr3t/);
    expect(hidden).toContain(`Received: \u001b[31m"${HIDDEN_VALUE}"\u001b[39m`);
    expect(hidden).toContain(`unexpected value "${HIDDEN_VALUE}"`);
    // In a live call log, as its lines go.
    expect(hideSecretsInLog(`- waiting for locator('#newpassword')\n  - unexpected value "abc"`)).toContain(
      `unexpected value "${HIDDEN_VALUE}"`,
    );
  });

  test('an assertion’s values stay on any other field', () => {
    const plain = assertion.replaceAll("getByLabel('Password')", "getByLabel('City')");
    expect(hideSecretsInLog(plain)).toBe(plain);
  });

  test('the value of a header named like a credential goes from a request’s log, the others stay', () => {
    const log = [
      'apiRequestContext.get: connect ECONNREFUSED',
      'Call log:',
      '  - → GET https://api.test/orders',
      '    - user-agent: Playwright/1.64.1',
      '    - authorization: Bearer abc.def.ghi',
      '    - x-api-key: abcd1234efgh5678',
      '    - private-token: glpat-0123456789',
    ].join('\n');
    const hidden = hideSecretsInLog(log);
    expect(hidden).not.toMatch(/abc\.def|abcd1234|glpat/);
    expect(hidden).toContain('    - user-agent: Playwright/1.64.1');
    expect(hidden).toContain(`    - authorization: ${HIDDEN_VALUE}`);
    expect(hideSecretsInLog('Error: something failed')).toBe('Error: something failed');
  });
});

describe('the secrets of an error, its fingerprint kept', () => {
  // As Playwright 1.64 writes them, and errors of the app under test.
  const errors = [
    'TokenExpiredError: jwt expired\n    at verify (src/auth.ts:3:5)',
    'Error: Auth: login redirect failed\n\nexpect(received).toBe(expected)',
    'Session: expired before checkout',
    [
      'locator.fill: Timeout 1500ms exceeded.',
      'Call log:',
      "  - waiting for getByLabel('Password')",
      '    - locator resolved to <input type="password" value="hunter2" id="p"/>',
      '  - fill("hunter2")',
    ].join('\n'),
    [
      'Error: expect(locator).not.toHaveValue(expected) failed',
      '',
      "Locator:  locator('input').nth(1)",
      'Expected: not "hunter2"',
      'Received: "hunter2"',
      '',
      'Call log:',
      "  - waiting for locator('input').nth(1)",
      '    9 × locator resolved to <input type="password" value="hunter2"/>',
      '      - unexpected value "hunter2"',
    ].join('\n'),
    [
      'locator.click: Timeout 5000ms exceeded.',
      'Call log:',
      `  - waiting for getByText('Choose type("A")')`,
      '\n---\n',
      'apiRequestContext.get: connect ECONNREFUSED',
      'Call log:',
      '  - → GET https://api.test/orders',
      '    - authorization: Bearer abc.def.ghi',
    ].join('\n'),
  ];

  test('go from its call logs and from the values its assertions read of a secret field', () => {
    const hidden = errors.map(hideSecretsInError).join('\n');
    expect(hidden).not.toMatch(/hunter2|abc\.def/);
    expect(hidden).toContain(`value="${HIDDEN_VALUE}"`);
    expect(hidden).toContain(`Expected: not "${HIDDEN_VALUE}"`);
    expect(hidden).toContain(`getByText('Choose type("A")')`);
  });

  test('leave the rest of its message as it is, so it fingerprints as it did', () => {
    for (const error of errors) {
      expect(extractErrorSignature(hideSecretsInError(error)), error).toEqual(extractErrorSignature(error));
    }
    expect(hideSecretsInError(errors[0]!)).toBe(errors[0]);
    expect(hideSecretsInError(errors[2]!)).toBe(errors[2]);
  });

  test('go by the shape of a credential anywhere in it: its message, its call log, its stack, colored or not', () => {
    const key = shaped('pd_', 'a3'.repeat(32));
    const jwt = shaped('eyJhbGciOiJIUzI1NiJ9', '.', 'eyJzdWIiOiIxIn0', '.', 'c2lnbmF0dXJlLXZhbHVl');
    const error = [
      `Error: expect(received).toBe(expected) // Object.is equality`,
      '',
      `Expected: "${shaped('pdc_', 'b4'.repeat(16))}"`,
      `Received: "${key}"`,
      `Error: 401 for Bearer ${jwt} with \u001b[31m${shaped('sk_live_', '4eC39HqLyjWDarjtT1zdp7dc')}\u001b[39m`,
      'Call log:',
      `  - → GET https://api.test/orders?key=${key}`,
      `    at Object.login (tests/${shaped('pwt_', 'c5'.repeat(16))}/helpers.ts:3:5)`,
    ].join('\n');
    const hidden = hideSecretsInError(error);
    expect(hidden).not.toMatch(/pd_|pdc_|pwt_|sk_live_|eyJ/);
    expect(hidden).toBe(
      [
        `Error: expect(received).toBe(expected) // Object.is equality`,
        '',
        `Expected: "${HIDDEN_VALUE}"`,
        `Received: "${HIDDEN_VALUE}"`,
        `Error: 401 for Bearer ${HIDDEN_VALUE} with \u001b[31m${HIDDEN_VALUE}\u001b[39m`,
        'Call log:',
        `  - → GET https://api.test/orders?key=${HIDDEN_VALUE}`,
        `    at Object.login (tests/${HIDDEN_VALUE}/helpers.ts:3:5)`,
      ].join('\n'),
    );
    // Hidden again, it stays as it is.
    expect(hideSecretsInError(hidden)).toBe(hidden);
  });

  test('take a time linear in the length of the text, for a long run of capitals too', () => {
    const started = Date.now();
    hideSecretsInLog(`  ${'A'.repeat(200_000)}: x`);
    hideSecretsInLog(`waiting for ${'A'.repeat(200_000)}`);
    hideSecretsInError(`Error\nCall log:\n  - waiting for ${'A'.repeat(200_000)}`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});

describe('a locator naming a field that holds a secret', () => {
  test('is one by a credential word, in English and in the languages Piwi speaks, or by a password field', () => {
    for (const locator of [
      "getByLabel('Password')",
      "locator('#pwd')",
      "getByLabel('PIN')",
      "getByPlaceholder('API key')",
      "getByLabel('Mot de passe')",
      "getByLabel('Passwort')",
      "getByLabel('Contraseña')",
      "getByLabel('Senha')",
      "getByLabel('CVV')",
      "locator('input[type=password]')",
      'locator(\'input[type="password"]\')',
      "getByRole('textbox', { name: 'Code' })",
      "locator('#newpassword')",
      "locator('#password1')",
      "getByLabel('PIN code')",
      "getByLabel('Verification code')",
      "getByLabel('One-time code')",
      "getByTestId('login-pw')",
    ]) {
      expect(isSecretLocator(locator), locator).toBe(true);
    }
  });

  test('is none otherwise, whatever the field holds', () => {
    for (const locator of [
      "getByLabel('Email')",
      "getByLabel('Coupon')",
      "getByLabel('Promo code')",
      "getByLabel('Postal code')",
      "getByRole('button', { name: 'Spinner' })",
      "getByRole('searchbox', { name: 'Search keywords' })",
      "locator('#city')",
    ]) {
      expect(isSecretLocator(locator), locator).toBe(false);
    }
  });
});

describe('hideKnownValues', () => {
  test('hides a value of 8 characters or more wherever it appears, repeated ones included', () => {
    const text = 'locator resolved to <div id="out">SAMPLE-SECRET-VALUE</div> then SAMPLE-SECRET-VALUE again';
    expect(hideKnownValues(text, ['SAMPLE-SECRET-VALUE'])).toBe(
      `locator resolved to <div id="out">${HIDDEN_VALUE}</div> then ${HIDDEN_VALUE} again`,
    );
  });

  test('hides a value as a quoted value of an ARIA snapshot escapes it', () => {
    const value = 'say "hello" \\ now';
    const escaped = 'say \\"hello\\" \\\\ now';
    expect(hideKnownValues(`- textbox: "${escaped}"`, [value])).toBe(`- textbox: "${HIDDEN_VALUE}"`);
    expect(hideKnownValues(`got ${value}`, [value])).toBe(`got ${HIDDEN_VALUE}`);
  });

  test('leaves a value under 8 characters, which would also match inside unrelated text', () => {
    expect(hideKnownValues('a <b>1234567</b> and abc', ['1234567', 'abc'])).toBe('a <b>1234567</b> and abc');
  });

  test('hides a text that is one of the values whole, spaces around it aside, whatever its length', () => {
    expect(hideKnownValues('1234', ['1234'])).toBe(HIDDEN_VALUE);
    expect(hideKnownValues(' 1234 ', [' 1234'])).toBe(HIDDEN_VALUE);
    expect(hideKnownValues('1234 5678', ['1234'])).toBe('1234 5678');
    expect(hideKnownValues('  ', ['  '])).toBe('  ');
    expect(hideKnownValues('a        b', ['        '])).toBe('a        b');
  });

  test('hides as `knownValuesHider` of the same values does, text by text', () => {
    const values = ['SAMPLE-SECRET-VALUE', 'say "hello" now', '12345678', '12345678-abcdefgh', '1234'];
    const hide = knownValuesHider(values);
    for (const text of [
      'got SAMPLE-SECRET-VALUE and say \\"hello\\" now',
      'tok 12345678-abcdefgh',
      ` 1234 `,
      cutText('waiting for SAMPLE-SECRET-VALUE', 18),
      'nothing here',
    ]) {
      expect(hide(text), text).toBe(hideKnownValues(text, values));
    }
    expect(hide('tok 12345678-abcdefgh')).toBe(`tok ${HIDDEN_VALUE}`);
  });

  test('hides each of several values, and leaves the text as it is with none, or empty ones', () => {
    expect(hideKnownValues('one-AAAAAAAA two-BBBBBBBB', ['AAAAAAAA', 'BBBBBBBB'])).toBe(
      `one-${HIDDEN_VALUE} two-${HIDDEN_VALUE}`,
    );
    expect(hideKnownValues('unchanged AAAAAAAA', [])).toBe('unchanged AAAAAAAA');
    expect(hideKnownValues('unchanged', [''])).toBe('unchanged');
  });

  test('hides each start of 4 characters or more of a value a cut left at the end, the text no longer than it was', () => {
    const value = 'SAMPLE-SECRET-VALUE';
    const text = `locator resolved to <div id="out">${value}</div>`;
    const at = text.indexOf(value);
    for (let kept = 1; kept < value.length; kept++) {
      const cut = cutText(text, at + kept + 1);
      expect(cut.endsWith(`${value.slice(0, kept)}${CUT_MARK}`)).toBe(true);
      const hidden = hideKnownValues(cut, [value]);
      if (kept < 4) {
        expect(hidden).toBe(cut);
        continue;
      }
      expect(hidden.endsWith(`${HIDDEN_VALUE}${CUT_MARK}`), hidden).toBe(true);
      expect(hidden).not.toContain(value.slice(0, 4));
      expect(hidden.length).toBeLessThanOrEqual(cut.length);
    }
  });

  test('hides the start of a value at a cut as a quoted value escapes it, and the longest start of several', () => {
    const escaped = cutText('- textbox: "say \\"hel', 19);
    expect(hideKnownValues(escaped, ['say "hello" now'])).toBe(`- textbox:${HIDDEN_VALUE}${CUT_MARK}`);
    const both = cutText('one xyzABCDEFG and more', 15);
    expect(hideKnownValues(both, ['ABCDEFGHIJ', 'xyzABCDEFGH'])).toBe(`one ${HIDDEN_VALUE}${CUT_MARK}`);
  });

  test('hides a value that holds another whole, cut or not, whichever is known first', () => {
    const line = '  - locator resolved to <div id="out">Secret-Pass-123</div>';
    for (const values of [
      ['Secret-Pa', 'Secret-Pass-123'],
      ['Secret-Pass-123', 'Secret-Pa'],
    ]) {
      expect(hideKnownValues(line, values)).toBe(`  - locator resolved to <div id="out">${HIDDEN_VALUE}</div>`);
      expect(hideKnownValues(cutText(line, 52), values)).toBe(
        `  - locator resolved to <div id="out">${HIDDEN_VALUE}${CUT_MARK}`,
      );
      expect(withoutFieldSecrets('- paragraph: Your new password is Secret-Pass-123', values)).toBe(
        `- paragraph: Your new password is ${HIDDEN_VALUE}`,
      );
    }
    expect(hideKnownValues('tok 12345678-abcdefgh', ['12345678', '12345678-abcdefgh'])).toBe(`tok ${HIDDEN_VALUE}`);
  });

  test('hides the start of a value before a cut mark inside a text, as Playwright cuts an element it previews', () => {
    const line = `  - locator resolved to <div id="out">${'x'.repeat(40)}SAMPLE-SE${CUT_MARK}</div>`;
    expect(hideKnownValues(line, ['SAMPLE-SECRET-VALUE'])).toBe(
      `  - locator resolved to <div id="out">${'x'.repeat(40)}${HIDDEN_VALUE}${CUT_MARK}</div>`,
    );
  });

  test('leaves a start under 4 characters at a mark, the end of a text not cut, and a value under 8 characters', () => {
    const page = `- heading "Cart"\n- paragraph: Loading g${CUT_MARK}`;
    expect(withoutFieldSecrets(page, ['gh-token-abcdef'])).toBe(page);
    expect(hideKnownValues(`waiting for SAM${CUT_MARK}`, ['SAMPLE-SECRET-VALUE'])).toBe(`waiting for SAM${CUT_MARK}`);
    expect(hideKnownValues(`waiting for SAMP${CUT_MARK}`, ['SAMPLE-SECRET-VALUE'])).toBe(
      `waiting ${HIDDEN_VALUE}${CUT_MARK}`,
    );
    expect(
      maskAriaSnapshot(`- paragraph: Read more about Secret${CUT_MARK}`, { secrets: ['Secret-Pass-123'], masks: [] }),
    ).toBe(`- paragraph: Read more abou${HIDDEN_VALUE}${CUT_MARK}`);
    expect(hideKnownValues('waiting for SAMPLE-SEC', ['SAMPLE-SECRET-VALUE'])).toBe('waiting for SAMPLE-SEC');
    const cut = cutText('waiting for 1234567', 15);
    expect(hideKnownValues(cut, ['1234567'])).toBe(cut);
    expect(hideKnownValues(cutText('no value here at all', 10), ['SAMPLE-SECRET-VALUE'])).toBe(`no value ${CUT_MARK}`);
  });
});

describe('cutText', () => {
  test('keeps a text that fits, and cuts a longer one to its bound with the cut mark last', () => {
    expect(cutText('short', 5)).toBe('short');
    expect(cutText('longer text', 6)).toBe(`longe${CUT_MARK}`);
    expect(cutText('longer text', 6)).toHaveLength(6);
  });
});
