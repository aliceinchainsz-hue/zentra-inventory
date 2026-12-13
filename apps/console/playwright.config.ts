import { defineConfig, devices } from '@playwright/test';
import { e2eArtifactsDirectory, standaloneE2ELifecycle, validatedE2EPort } from '../../scripts/e2e-config.ts';
const port = validatedE2EPort(process.env.ZENTRA_E2E_CONSOLE_PORT, 3000, 'ZENTRA_E2E_CONSOLE_PORT');
const managed = process.env.ZENTRA_ACCEPTANCE_MANAGED === 'true';
const target = process.env.ZENTRA_E2E_CONSOLE_TARGET;
if(target && !['application','secure-entry'].includes(target))throw new Error('Unknown console E2E target');

export default defineConfig({
  testDir: './tests/e2e',
  ...(target==='application'?{testIgnore:['**/credential-entry.spec.ts','**/managed-queue-controls.spec.ts']}:target==='secure-entry'?{testMatch:['**/credential-entry.spec.ts','**/managed-queue-controls.spec.ts']}:{}),
  timeout: 30000,
  fullyParallel: false,
  workers: 1,
  reporter: [['list'], ['json', { outputFile: process.env.ZENTRA_E2E_REPORT || 'test-results/results.json' }]],
  outputDir: managed ? e2eArtifactsDirectory(process.env.ZENTRA_E2E_ARTIFACTS_BASE, 'console', '../../.local/acceptance-artifacts/console') : 'test-results',
  use: { baseURL: `http://127.0.0.1:${port}`, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  ...(managed ? {} : standaloneE2ELifecycle('console', port)),
});
