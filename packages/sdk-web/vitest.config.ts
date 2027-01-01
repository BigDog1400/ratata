import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  // Allow release tests to run from a clean checkout without prebuilt workspace packages.
  resolve: {
    alias: {
      '@ratata/core': fileURLToPath(new URL('../sdk-core/src/index.ts', import.meta.url)),
      '@ratata/replay-protocol': fileURLToPath(new URL('../replay-protocol/src/index.ts', import.meta.url)),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
  },
})
