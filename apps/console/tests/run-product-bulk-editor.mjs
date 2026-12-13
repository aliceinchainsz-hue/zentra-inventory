import fs from 'node:fs/promises';
import path from 'node:path';
import net from 'node:net';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { build } from 'vite';
import react from '@vitejs/plugin-react';
import { cleanEnvironment } from '../../../scripts/local/profile.mjs';
import { spawnOwnedService, stopOwnedService, ownedServiceIsClosed } from '../../../scripts/owned-service.mjs';

const root = path.resolve(import.meta.dirname, '../../..'), consoleRoot = path.join(root, 'apps/console'), runId = randomUUID(), evidence = path.join(root, '.local/product-bulk-verification', runId), outDir = path.join(root, '.acceptance/product-bulk-' + runId);
await fs.mkdir(evidence, { recursive: true });
const report = { format: 'zentra-product-bulk-editor-ui-verification-v1', runId, startedAt: new Date().toISOString(), syntheticOnly: true, realDatabaseUsed: false, realAccountsUsed: false, installedFilesChanged: false, componentHarness: true, nextApplicationAcceptance: false };
async function snapshot() { const files = ['apps/console/app/product-bulk-editor.tsx', 'apps/console/app/product-bulk-editor.css', 'apps/console/lib/product-bulk-contract.ts', 'apps/console/lib/product-bulk-journal.ts', 'apps/console/lib/api.ts', 'apps/console/lib/domain.ts', 'apps/console/app/globals.css', 'apps/console/app/brand-theme.css', 'apps/console/tests/product-bulk-editor.test.ts', 'apps/console/tests/run-product-bulk-editor.mjs', ...['harness.tsx', 'index.html', 'playwright.config.ts', 'product-bulk-editor.spec.ts'].map(file => 'apps/console/tests/bulk-browser/' + file)]; const hash = createHash('sha256'); for (const file of files.sort()) { hash.update(file + '\0'); hash.update(await fs.readFile(path.join(root, file))); hash.update('\0'); } return { digest: hash.digest('hex'), files: files.length }; }
const before = await snapshot(); report.selectedInputs = before;
const listener = net.createServer(); listener.listen(0, '127.0.0.1'); await once(listener, 'listening'); const port = listener.address().port; await new Promise((done, fail) => listener.close(error => error ? fail(error) : done()));
const env = cleanEnvironment({ ZENTRA_PRODUCT_BULK_PORT: String(port), ZENTRA_PRODUCT_BULK_REPORT: path.join(evidence, 'browser.json'), ZENTRA_PRODUCT_BULK_ARTIFACTS: path.join(evidence, 'artifacts') });
let service, stdout, stderr;
try {
  await build({ root: path.join(consoleRoot, 'tests/bulk-browser'), configFile: false, plugins: [react()], envPrefix: 'ZENTRA_BULK_PUBLIC_', define: { 'process.env.NEXT_PUBLIC_API_URL': JSON.stringify('/api') }, build: { outDir, emptyOutDir: true } });
  service = spawnOwnedService({ root, runId, name: 'product-bulk-component', kind: 'vite-preview', args: ['--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', outDir], cwd: root, env }); report.ownedPid = service.child.pid; report.port = port;
  stdout = await fs.open(path.join(evidence, 'preview.out.log'), 'wx'); stderr = await fs.open(path.join(evidence, 'preview.err.log'), 'wx'); service.child.stdout.on('data', bytes => void stdout.write(bytes)); service.child.stderr.on('data', bytes => void stderr.write(bytes)); await service.ready;
  const response = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(10000) }); assert.equal(response.status, 200);
  const log = await fs.open(path.join(evidence, 'browser.log'), 'wx'); try { const child = spawn(process.execPath, ['node_modules/@playwright/test/cli.js', 'test', '--config', 'tests/bulk-browser/playwright.config.ts'], { cwd: consoleRoot, env, windowsHide: true, stdio: ['ignore', log.fd, log.fd] }); const [code] = await once(child, 'close'); assert.equal(code, 0, 'BULK_BROWSER_FAILED'); } finally { await log.close(); }
  const result = JSON.parse(await fs.readFile(path.join(evidence, 'browser.json'), 'utf8')); report.stats = result.stats; for (const field of ['skipped', 'unexpected', 'flaky']) assert.equal(result.stats[field], 0); assert.equal(result.stats.expected, 15); assert.deepEqual(await snapshot(), before); report.status = 'passed';
} catch (error) { report.status = 'failed'; report.failure = error.code ?? error.name; report.message = String(error.message).split('\n')[0]; process.exitCode = 1; }
finally { if (service) { try { await stopOwnedService(service); } catch (error) { report.shutdownFailure = String(error.message); report.status = 'shutdown-unconfirmed'; process.exitCode = 1; } report.ownedServiceClosed = ownedServiceIsClosed(service); } await stdout?.close(); await stderr?.close(); report.completedAt = new Date().toISOString(); report.evidenceDirectory = evidence; await fs.writeFile(path.join(evidence, 'summary.json'), JSON.stringify(report, null, 2)); await fs.mkdir(path.join(root, 'evidence'), { recursive: true }); await fs.writeFile(path.join(root, 'evidence/product-bulk-editor-ui-latest.json'), JSON.stringify(report, null, 2)); console.log(JSON.stringify(report)); }
