import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    env: {
      USE_EMBEDDED_INFRA: process.env.USE_EMBEDDED_INFRA ?? '1',
    },
    testTimeout: 30000,
    hookTimeout: 30000,
  },
});
