import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', testMatch: ['dashboard.pw.ts', 'refinement.pw.ts', 'stability.pw.ts', 'task019-catalog.pw.ts', 'task020-import.pw.ts', 'task021-publish-sync.pw.ts'], fullyParallel: false, workers: 1, timeout: 90000,
  expect: { timeout: 15000 }, outputDir: process.env.WEB_TEST_OUTPUT ? `${process.env.WEB_TEST_OUTPUT}/playwright` : '../../output/task-006/playwright',
  reporter: [['list'], ['json', { outputFile: process.env.WEB_TEST_OUTPUT ? `${process.env.WEB_TEST_OUTPUT}/results.json` : '../../output/task-006/playwright-results.json' }]],
  use: { baseURL: process.env.WEB_TEST_ORIGIN ?? 'http://localhost:5173', channel: 'chrome', viewport: { width: 1440, height: 1000 }, trace: 'off', screenshot: 'off', video: 'off' },
});
