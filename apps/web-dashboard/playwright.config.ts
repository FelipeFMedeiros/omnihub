import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', testMatch: '**/*.pw.ts', fullyParallel: false, workers: 1, timeout: 90000,
  expect: { timeout: 15000 }, outputDir: '../../output/task-006/playwright',
  reporter: [['list'], ['json', { outputFile: '../../output/task-006/playwright-results.json' }]],
  use: { baseURL: 'http://localhost:5173', channel: 'chrome', viewport: { width: 1440, height: 1000 }, trace: 'off', screenshot: 'off', video: 'off' },
});
