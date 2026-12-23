import { defineConfig } from '@playwright/test';
import { withOptimizations, type Optimizations } from '../../../src/index';

/** What `levers.spec.ts` gives the run: JSON, but for the preset (the empty text for none) and the output folder. */
export interface LeversEnv {
  /** Without it, the tests run on `@playwright/test`'s `test` (`fixtures.ts`). */
  LEVERS_PRESET?: string;
  LEVERS_OPTIONS?: string;
  LEVERS_USE?: string;
  LEVERS_PROJECT_USE?: string;
  LEVERS_OUTPUT?: string;
}
const env = process.env as LeversEnv;

export default withOptimizations(
  defineConfig({
    testDir: '.',
    testMatch: ['screenshots.check.ts', 'reuse.check.ts', 'motion.check.ts'],
    outputDir: env.LEVERS_OUTPUT,
    workers: 1,
    use: JSON.parse(env.LEVERS_USE ?? '{}'),
    projects: [{ name: 'levers', use: JSON.parse(env.LEVERS_PROJECT_USE ?? '{}') }],
  }),
  {
    preset: (env.LEVERS_PRESET || undefined) as Optimizations['preset'],
    compileCache: false,
    ...(JSON.parse(env.LEVERS_OPTIONS ?? '{}') as Optimizations),
  },
);
