import { defineConfig } from 'vitest/config';

// Integration tests share one Postgres database (`invoicepilot_test`), so files run one at a
// time; global setup recreates it from the migrations once per run.
export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    globalSetup: ['tests/global-setup.ts'],
    setupFiles: ['tests/setup-env.ts'],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 30_000,
  },
});
