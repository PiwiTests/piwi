import { defineConfig } from 'oxlint'
import base from '../../shared/oxlint.baseConfig.mts'

export default defineConfig({
  ...base,
  plugins: ['typescript', 'unicorn', 'import'],
  ignorePatterns: [...base.ignorePatterns],
  rules: {
    ...base.rules,
    'unicorn/prefer-node-protocol': 'error',
    '@typescript-eslint/consistent-type-imports': 'error',
  },
  overrides: [
    {
      // The split runs in the dashboard's server, its demo's service worker and a shard's Playwright process: no Node
      // built-ins and no other package.
      files: ['src/**/*.ts'],
      rules: {
        'no-restricted-imports': [
          'error',
          {
            patterns: [
              { group: ['node:*'], message: 'The split must stay Node-free: it runs in the demo too.' },
              { group: ['**/application/**', '**/reporter/**', '@piwitests/*'], message: 'The split imports no other package.' },
            ],
          },
        ],
      },
    },
  ],
})
