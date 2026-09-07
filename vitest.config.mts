import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts', 'tests/**/*.test.tsx'],
    globals: true,
    testTimeout: 30000,
    clearMocks: true,
    restoreMocks: true,
    coverage: {
      reporter: ['text', 'html'],
    },
  },
});
