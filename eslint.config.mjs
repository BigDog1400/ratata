import tsParser from '@typescript-eslint/parser'
import oracles from '@tanstack/eslint-plugin-oracles'

export default [
  {
    name: 'ratata/global-ignores',
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/coverage/**',
      '**/target/**',
      'crates/**',
      'spec/**',
      'docs/**',
      'benches/**',
      'tests/e2e/**',
      '.agents/**',
      '.claude/**',
      'packages/sdk-react-native/android/**',
      'packages/sdk-react-native/ios/**',
      '**/routeTree.gen.ts',
    ],
  },
  {
    name: 'ratata/typescript-parser',
    files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
      parserOptions: {
        ecmaFeatures: { jsx: true },
      },
    },
  },
  {
    // Prevent duplicate object keys (e.g., duplicate `owns` keys in oracleProperty calls).
    name: 'ratata/no-dupe-keys',
    files: ['**/*.{js,mjs,cjs,jsx,ts,tsx,mts,cts}'],
    rules: {
      'no-dupe-keys': 'error',
    },
  },
  // Oracle test files (**/*oracle*.{ts,tsx,js,jsx,mjs}); sets linterOptions.noInlineConfig: true.
  oracles.configs.recommended,
  // Production source under packages/*/src/** and src/** (oracle/probe-form + no-oracle-disable).
  oracles.configs.production,
  // Extend oracle production rules to apps/*/src/** (e.g., apps/dashboard/src/**),
  // preserving the preset's built-in tool config ignores.
  {
    ...oracles.configs.production,
    name: 'oracle/production-apps',
    files: ['apps/*/src/**/*.{ts,tsx,js,jsx,mjs}'],
    ignores: [...(oracles.configs.production.ignores ?? [])],
  },
]
