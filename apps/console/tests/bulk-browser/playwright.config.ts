import { defineConfig, devices } from '@playwright/test';
const port = Number(process.env.ZENTRA_PRODUCT_BULK_PORT);
if (!Number.isSafeInteger(port) || port < 1024 || port > 65535) throw new Error('An isolated bulk-editor port is required.');
export default defineConfig({
  testDir: '.', testMatch: 'product-bulk-editor.spec.ts', timeout: 30000, workers: 1, retries: 0,
  reporter: [['list'], ['json', { outputFile: process.env.ZENTRA_PRODUCT_BULK_REPORT }]],
  outputDir: process.env.ZENTRA_PRODUCT_BULK_ARTIFACTS,
  use: { baseURL: `http://127.0.0.1:${port}`, screenshot: 'only-on-failure', trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
});
