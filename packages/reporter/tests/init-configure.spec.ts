import * as vm from 'node:vm';
import { describe, it, expect } from 'vitest';
import {
  ensureGitignoreEntry,
  fixturesContents,
  recordDevDependency,
  upsertEnvKeys,
  wrapPlaywrightConfig,
} from '../src/cli/configure.js';

const CLEAN_CONFIG = `import { defineConfig } from '@playwright/test'

export default defineConfig({
  testDir: './tests',
  use: {
    trace: 'retain-on-failure',
  },
})
`;

describe('wrapPlaywrightConfig', () => {
  it('wraps a plain defineConfig export and adds the import', () => {
    const edit = wrapPlaywrightConfig(CLEAN_CONFIG, { serverUrl: 'http://localhost:3000', projectName: 'checkout' });
    expect(edit.status).toBe('updated');
    expect(edit.text).toContain("import { wrapConfig } from '@piwitests/reporter'");
    expect(edit.text).toContain('export default wrapConfig(');
    expect(edit.text).toContain('defineConfig({');
    expect(edit.text).toContain("serverUrl: process.env.PIWI_DASHBOARD_URL || 'http://localhost:3000',");
    expect(edit.text).toContain("projectName: 'checkout',");
    // The original Playwright import survives.
    expect(edit.text).toContain("import { defineConfig } from '@playwright/test'");
    // The reporter import lands next to the existing imports, above the export.
    expect(edit.text).toMatch(
      /import \{ defineConfig \} from '@playwright\/test'\nimport \{ wrapConfig \} from '@piwitests\/reporter'/,
    );
    expect(edit.text.indexOf('wrapConfig }')).toBeLessThan(edit.text.indexOf('export default'));
  });

  it('produces valid, balanced output for a config that itself contains parens and strings', () => {
    const tricky = `import { defineConfig } from '@playwright/test'

export default defineConfig({
  webServer: { command: 'node server.js', url: 'http://localhost:3000/(health)' },
  use: { baseURL: process.env.BASE_URL ?? 'http://localhost:3000' },
})
`;
    const edit = wrapPlaywrightConfig(tricky, { serverUrl: 'http://localhost:3000', projectName: 'app' });
    expect(edit.status).toBe('updated');
    // Every open paren still has a close paren.
    const opens = (edit.text.match(/\(/g) ?? []).length;
    const closes = (edit.text.match(/\)/g) ?? []).length;
    expect(opens).toBe(closes);
    expect(edit.text).toContain('wrapConfig(');
  });

  it('writes a server URL that PIWI_DASHBOARD_URL overrides, so a CI job reports where its variable says', () => {
    const edit = wrapPlaywrightConfig(CLEAN_CONFIG, { serverUrl: 'http://localhost:3000', projectName: 'checkout' });
    const options = edit.text.slice(edit.text.lastIndexOf('{\n    serverUrl'), edit.text.lastIndexOf('}') + 1);
    const serverUrl = (env: Record<string, string>) =>
      (vm.runInNewContext(`(${options})`, { process: { env } }) as { serverUrl: string }).serverUrl;

    expect(serverUrl({})).toBe('http://localhost:3000');
    expect(serverUrl({ PIWI_DASHBOARD_URL: 'https://piwi.example.com' })).toBe('https://piwi.example.com');
    expect(serverUrl({ PIWI_DASHBOARD_URL: '' })).toBe('http://localhost:3000');
  });

  it('writes desktopApp when it is given', () => {
    const edit = wrapPlaywrightConfig(CLEAN_CONFIG, {
      serverUrl: 'https://piwi.example.com',
      projectName: 'checkout',
      desktopApp: 'prefer',
    });
    expect(edit.text).toContain(
      "serverUrl: process.env.PIWI_DASHBOARD_URL || 'https://piwi.example.com',\n    projectName: 'checkout',\n    desktopApp: 'prefer',",
    );
    expect(wrapPlaywrightConfig(CLEAN_CONFIG, { projectName: 'checkout' }).text).not.toContain('desktopApp');
  });

  it('omits serverUrl from the literal when it is not provided', () => {
    const edit = wrapPlaywrightConfig(CLEAN_CONFIG, { projectName: 'checkout' });
    expect(edit.status).toBe('updated');
    expect(edit.text).not.toContain('serverUrl:');
    expect(edit.text).toContain("projectName: 'checkout',");
  });

  it('is idempotent — a config that already names the reporter is left alone', () => {
    const already = wrapPlaywrightConfig(CLEAN_CONFIG, { projectName: 'checkout' }).text;
    const second = wrapPlaywrightConfig(already, { projectName: 'checkout' });
    expect(second.status).toBe('already');
    expect(second.text).toBe(already);
  });

  it('reports manual (never mangles) when there is no defineConfig default export', () => {
    const odd = `import { chromium } from '@playwright/test'\nexport default { use: {} }\n`;
    const edit = wrapPlaywrightConfig(odd, { projectName: 'x' });
    expect(edit.status).toBe('manual');
    expect(edit.text).toBe(odd);
    expect(edit.detail).toMatch(/wrapConfig/);
  });

  it('wraps the live export, not one commented out above it, and reads no commented-out import as the reporter', () => {
    const config = [
      "import { defineConfig } from '@playwright/test';",
      "// import { wrapConfig } from '@piwitests/reporter';",
      '/* export default defineConfig({ testDir: "./old" }); */',
      "// export default defineConfig({ testDir: './older' });",
      "export default defineConfig({ testDir: './tests', use: { baseURL: 'http://localhost:3000' } });",
      '',
    ].join('\n');
    const edit = wrapPlaywrightConfig(config, { projectName: 'checkout' });
    expect(edit.status).toBe('updated');
    expect(edit.text).toContain("/* export default defineConfig({ testDir: \"./old\" }); */");
    expect(edit.text).toContain("// export default defineConfig({ testDir: './older' });");
    expect(edit.text).toContain("export default wrapConfig(\n  defineConfig({ testDir: './tests'");
  });

  it('adds the import outside a block comment that holds an older config', () => {
    const config = [
      "import { defineConfig } from '@playwright/test';",
      '/*',
      "import { devices } from '@playwright/test';",
      "export default defineConfig({ projects: [devices['Desktop Chrome']] });",
      '*/',
      "export default defineConfig({ testDir: './tests' });",
      '',
    ].join('\n');
    const edit = wrapPlaywrightConfig(config, { projectName: 'checkout' });
    expect(edit.status).toBe('updated');
    expect(edit.text.startsWith("import { defineConfig } from '@playwright/test';\nimport { wrapConfig }")).toBe(true);
    expect(edit.text).toContain("*/\nexport default wrapConfig(\n  defineConfig({ testDir: './tests' })");
  });

  it('reads a quote inside a regex literal as no string, so later comments stay comments', () => {
    const config = [
      "import { defineConfig } from '@playwright/test';",
      "const baseURL = process.env.BASE_URL?.replace(/^['\"]|['\"]$/g, '');",
      "// export default defineConfig({ testDir: './old' });",
      "export default defineConfig({ testDir: './tests', use: { baseURL } });",
      '',
    ].join('\n');
    const edit = wrapPlaywrightConfig(config, { projectName: 'checkout' });
    expect(edit.status).toBe('updated');
    expect(edit.text).toContain("// export default defineConfig({ testDir: './old' });");
    expect(edit.text).toContain("export default wrapConfig(\n  defineConfig({ testDir: './tests', use: { baseURL } })");
  });

  const wrap = (source: string) => wrapPlaywrightConfig(source, { projectName: 'shop' });

  it.each([
    ['a parenthesis in a string', "defineConfig({ name: 'a) b', other: \"(\" })"],
    ['a string holding an escaped quote', "defineConfig({ name: 'it\\'s ) here' })"],
    ['a parenthesis in a template, and in what it substitutes', 'defineConfig({ name: `a) ${fn({ a: `)${1}` })} (` })'],
    ['a parenthesis in a regex literal', 'defineConfig({ testMatch: /\\)[/)]\\(\\(/, a: (4 / 2) / 1 })'],
    ['a regex literal after a keyword', 'defineConfig({ grep: (() => { return /\\)/ })() })'],
    ['a parenthesis in a comment', 'defineConfig({ /* ) */ a: 1, // )\n })'],
  ])('finds the end of the call past %s', (_case, call) => {
    const edit = wrap(`import { defineConfig } from '@playwright/test'\n\nexport default ${call};\n`);
    expect(edit.status).toBe('updated');
    expect(edit.text).toContain(`export default wrapConfig(\n  ${call},\n  {`);
    expect(edit.text.endsWith(')\n;\n') || edit.text.endsWith(');\n')).toBe(true);
  });

  it('wraps the export, not a string that shows one', () => {
    const shown = "const help = 'export default defineConfig({ a: 1 })';\n";
    const edit = wrap(`${shown}export default defineConfig({ b: 2 })\n`);
    expect(edit.text).toContain(shown);
    expect(edit.text).toContain('wrapConfig(\n  defineConfig({ b: 2 }),');
  });

  it('keeps Windows line endings', () => {
    const edit = wrap(CLEAN_CONFIG.replace(/\n/g, '\r\n'));
    expect(edit.status).toBe('updated');
    expect(edit.text.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
  });

  it('shows a CommonJS config how to wrap itself with require', () => {
    const { status, detail } = wrap("const { defineConfig } = require('@playwright/test')\nmodule.exports = defineConfig({})\n");
    expect(status).toBe('manual');
    expect(detail).toContain("const { wrapConfig } = require('@piwitests/reporter')");
    expect(detail).toContain('module.exports = wrapConfig(defineConfig(');
    expect(wrap('export default { testDir: "." }\n').detail).toContain("import { wrapConfig } from '@piwitests/reporter'");
  });

  it('escapes a quote in the project name so the literal stays valid', () => {
    const edit = wrapPlaywrightConfig(CLEAN_CONFIG, { projectName: "o'brien" });
    expect(edit.text).toContain("projectName: 'o\\'brien',");
  });
});

describe('fixturesContents', () => {
  it('extends the base test with the Piwi fixtures', () => {
    const contents = fixturesContents();
    expect(contents).toContain("import { piwiFixtures } from '@piwitests/reporter'");
    expect(contents).toContain('export const test = base.extend(piwiFixtures)');
    expect(contents).toContain('export { expect }');
  });
});

describe('upsertEnvKeys', () => {
  it('adds keys that are absent and preserves a trailing newline', () => {
    const { text, added } = upsertEnvKeys('', [
      ['PIWI_DASHBOARD_URL', 'http://localhost:3000'],
      ['PIWI_API_KEY', ''],
    ]);
    expect(added).toEqual(['PIWI_DASHBOARD_URL', 'PIWI_API_KEY']);
    expect(text).toBe('PIWI_DASHBOARD_URL=http://localhost:3000\nPIWI_API_KEY=\n');
  });

  it('never overwrites a key the user already set', () => {
    const existing = 'PIWI_API_KEY=pd_existing\n';
    const { text, added } = upsertEnvKeys(existing, [['PIWI_API_KEY', 'pd_new']]);
    expect(added).toEqual([]);
    expect(text).toBe(existing);
  });

  it('replaces the value of a key it is told to, on its own line alone', () => {
    const text = 'A=1\r\n  export PIWI_API_KEY = old\r\nPIWI_API_KEY=\r\nB=2\r\n';
    expect(upsertEnvKeys(text, [['PIWI_API_KEY', 'pd_$&new'], ['C', '3']], ['PIWI_API_KEY'])).toEqual({
      text: 'A=1\r\n  export PIWI_API_KEY =pd_$&new\r\nPIWI_API_KEY=pd_$&new\r\nB=2\r\nC=3\r\n',
      added: ['C'],
      replaced: ['PIWI_API_KEY'],
    });
  });

  it('recognizes a key set with export, or with spaces around the =', () => {
    const existing = 'export PIWI_API_KEY=pd_existing\nPIWI_DASHBOARD_URL = http://x\n';
    const { text, added } = upsertEnvKeys(existing, [
      ['PIWI_DASHBOARD_URL', 'http://y'],
      ['PIWI_API_KEY', 'pd_new'],
    ]);
    expect(added).toEqual([]);
    expect(text).toBe(existing);
  });

  it('appends a newline before adding when the file lacks one', () => {
    const { text } = upsertEnvKeys('EXISTING=1', [['PIWI_DASHBOARD_URL', 'http://x']]);
    expect(text).toBe('EXISTING=1\nPIWI_DASHBOARD_URL=http://x\n');
  });
});

describe('ensureGitignoreEntry', () => {
  it('adds .env when missing', () => {
    const { text, added } = ensureGitignoreEntry('node_modules\n');
    expect(added).toBe(true);
    expect(text).toBe('node_modules\n.env\n');
  });

  it('keeps Windows line endings', () => {
    expect(ensureGitignoreEntry('dist\r\n', '.env').text).toBe('dist\r\n.env\r\n');
  });

  it('does nothing when .env is already ignored', () => {
    const { text, added } = ensureGitignoreEntry('node_modules\n.env\n');
    expect(added).toBe(false);
    expect(text).toBe('node_modules\n.env\n');
  });
});

describe('recordDevDependency', () => {
  it('adds the package to devDependencies in name order, keeping the file\'s indentation and final newline', () => {
    const source = '{\n    "name": "shop",\n    "devDependencies": {\n        "@playwright/test": "^1.59.0",\n        "typescript": "^5.9.0"\n    }\n}\n';
    const { text, status } = recordDevDependency(source, '@piwitests/reporter', '^0.64.0');
    expect(status).toBe('updated');
    expect(text).toBe(
      '{\n    "name": "shop",\n    "devDependencies": {\n        "@piwitests/reporter": "^0.64.0",\n' +
        '        "@playwright/test": "^1.59.0",\n        "typescript": "^5.9.0"\n    }\n}\n',
    );
  });

  it('creates devDependencies, and keeps tabs and Windows line endings', () => {
    const { text } = recordDevDependency('{\r\n\t"name": "shop"\r\n}\r\n', '@piwitests/reporter', '^0.64.0');
    expect(text).toBe('{\r\n\t"name": "shop",\r\n\t"devDependencies": {\r\n\t\t"@piwitests/reporter": "^0.64.0"\r\n\t}\r\n}\r\n');
  });

  it('leaves a package.json that lists the package, or that it cannot read, as it is', () => {
    const listed = '{ "dependencies": { "@piwitests/reporter": "^0.60.0" } }';
    expect(recordDevDependency(listed, '@piwitests/reporter', '^0.64.0')).toEqual({ text: listed, status: 'already' });
    expect(recordDevDependency('{ "name": ', '@piwitests/reporter', '^0.64.0')).toEqual({ text: '{ "name": ', status: 'manual' });
    expect(recordDevDependency('[]', '@piwitests/reporter', '^0.64.0').status).toBe('manual');
  });
});
