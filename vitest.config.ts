/**
 * Vitest configuration for ClinGuard's unit and integration test suites (`./tests/`).
 *
 * Uses the Node environment (matching the Forge `nodejs24.x` backend runtime),
 * automatically clears and restores mocks between tests so in-memory `forgeMocks.ts`
 * state does not leak across suites, and maps `@/*` to `./src/*`.
 */
import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  test: {
    // Run tests in Node rather than jsdom; backend logic and resolvers rely on `node:crypto`.
    environment: 'node',
    // Keep tests isolated under `./tests/` outside `./src/` so test code is never bundled into Forge.
    include: ['tests/**/*.test.ts'],
    // Reset spy call counts and implementations between every `it()` block.
    clearMocks: true,
    restoreMocks: true,
  },
  resolve: {
    alias: {
      // Allow tests and source modules to reference `./src/*` cleanly via `@/*`.
      '@': path.resolve(__dirname, 'src'),
    },
  },
});
