import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests',
  testMatch: 'task018-provisioned.pw.ts',
  workers: 1,
  fullyParallel: false,
  timeout: 90_000,
  expect: { timeout: 15_000 },
  outputDir: process.env.TASK018_BROWSER_OUTPUT ? `${process.env.TASK018_BROWSER_OUTPUT}/playwright` : '../../output/task-018/dev/playwright',
  reporter: [
    ['list'],
    ['json', { outputFile: process.env.TASK018_BROWSER_OUTPUT ? `${process.env.TASK018_BROWSER_OUTPUT}/browser-results.json` : '../../output/task-018/dev/browser-results.json' }],
  ],
  use: {
    baseURL: process.env.TASK018_BASE_URL ?? 'http://localhost:13018',
    channel: 'chrome',
    viewport: { width: 1440, height: 1000 },
    trace: 'off',
    screenshot: 'off',
    video: 'off',
  },
});
