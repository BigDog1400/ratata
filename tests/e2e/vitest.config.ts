import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['src/self-test/**/*.self.test.ts'],
    testTimeout: 45_000,
    hookTimeout: 45_000,
    sequence: {
      concurrent: false,
    },
  },
});
