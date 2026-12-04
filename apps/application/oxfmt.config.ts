import { defineConfig } from 'oxfmt';
import base from '../../shared/oxfmt.baseConfig.mts';

export default defineConfig({
  ...base,
  // `snapshot-locator-script.ts` is written by `npm run app:generate:locator-script`, which a unit test holds it to.
  ignorePatterns: ['.nuxt/', '.output/', 'dist/', 'node_modules', 'shared/snapshot-locator-script.ts'],
});
