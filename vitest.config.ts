import { defineConfig } from 'vitest/config'

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    include: ['packages/*/tests/**/*.spec.ts'],
    globalSetup: ['packages/cli/tests/outside/support/build.ts'],
  },
})
