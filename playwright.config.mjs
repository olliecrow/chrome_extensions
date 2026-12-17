import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: '.',
  testMatch: ['tools/smoke.spec.mjs', 'extensions/*/test/e2e/*.spec.mjs'],
  outputDir: 'test-results',
  timeout: 30_000,
  retries: 0,
  workers: 2,
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  reporter: process.env.CI ? [['list'], ['github']] : 'list',
  // The test runner also traces contexts that tools/ext-harness.mjs launches.
  use: { trace: 'retain-on-failure' },
});
