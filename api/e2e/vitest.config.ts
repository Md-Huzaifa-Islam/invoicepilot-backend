import { defineConfig } from 'vitest/config';

// Runs against the running Docker stack (`make up && make seed`), not the test database.
export default defineConfig({
  test: {
    include: ['e2e/**/*.e2e.test.ts'],
    fileParallelism: false,
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
