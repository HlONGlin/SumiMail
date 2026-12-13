import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-plugin';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [cloudflareTest(async () => ({
    wrangler: { configPath: './wrangler.example.jsonc' },
    miniflare: {
      r2Buckets: ['TEST_MAIL_ASSETS'],
      bindings: {
        TEST_MIGRATIONS: await readD1Migrations('./migrations'),
        AUTH_SECRET: 'fixture-moe-salt',
        SESSION_SECRET: 'fixture-session-secret-for-integration-tests',
        REALTIME_MODE: 'do',
        SITE_ORIGIN: 'https://sumimail.example.org',
      },
    },
  }))],
  test: { include: ['test/**/*.test.ts'], testTimeout: 15_000 },
});
