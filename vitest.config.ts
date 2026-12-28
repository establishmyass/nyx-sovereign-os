import { defineConfig } from 'vitest/config'

// Paid trials use explicit standalone entry points. A local or CI credential must
// never silently change route selection or connect a stand-in test to a real account.
for (const key of Object.keys(process.env)) {
  if (/(?:_API_KEY|_ACCESS_TOKEN|_AUTH_TOKEN|_BOT_TOKEN|_SECRET_KEY|_CLIENT_SECRET)$/.test(key) ||
    ['NYX_MASTER_KEY','GOOGLE_APPLICATION_CREDENTIALS','GITHUB_TOKEN','GH_TOKEN','AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY'].includes(key)) delete process.env[key]
}

export default defineConfig({
  resolve: {
    tsconfigPaths: true,
  },
  test: {
    include: ['packages/*/tests/**/*.spec.ts'],
    globalSetup: ['packages/cli/tests/outside/support/build.ts'],
  },
})
