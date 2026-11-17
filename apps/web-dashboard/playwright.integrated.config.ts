import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests', testMatch: 'integrated.pw.ts', workers: 1, fullyParallel: false, timeout: 90000,
  expect: { timeout: 15000 }, outputDir: '../../output/task-015/dev/playwright',
  reporter: [['list'], ['json', { outputFile: '../../output/task-015/dev/browser-results.json' }]],
  use: { baseURL: 'http://localhost:3000', channel: 'chrome', viewport: { width: 1440, height: 1000 }, trace: 'off', screenshot: 'off', video: 'off' },
});
