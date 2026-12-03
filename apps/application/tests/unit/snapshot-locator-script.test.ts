import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { OUTPUT, bundleLocatorScript, locatorScriptModule } from '../../scripts/generate-locator-script.mjs';

describe('the snapshot frame’s locator script', () => {
  it('is what `npm run app:generate:locator-script` writes from the tool and the engine', async () => {
    const written = locatorScriptModule(await bundleLocatorScript());
    expect(
      readFileSync(OUTPUT, 'utf8') === written,
      'shared/snapshot-locator-script.ts differs from its sources: run `npm run app:generate:locator-script`',
    ).toBe(true);
  });

  it('holds nothing that would end or reopen its script element in a document', async () => {
    const script = await bundleLocatorScript();
    expect(script).not.toMatch(/<\/script|<!--|<script/i);
  });
});
