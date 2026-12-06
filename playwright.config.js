import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './test/ui',
  timeout: 45_000,
  workers: 1,
  use: {
    baseURL: 'http://127.0.0.1:8787',
    channel: process.env.PLAYWRIGHT_CHANNEL || undefined,
    httpCredentials: { username: 'admin', password: 'local-ui-preview' },
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
  webServer: {
    command: 'node scripts/seed-preview.mjs --non-interactive && node node_modules/wrangler/bin/wrangler.js dev --local --config wrangler.preview.toml --ip 127.0.0.1 --port 8787',
    url: 'http://127.0.0.1:8787',
    reuseExistingServer: !process.env.CI,
    timeout: 90_000,
  },
});
