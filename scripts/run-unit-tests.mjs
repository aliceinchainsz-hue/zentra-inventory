#!/usr/bin/env node
// Cross-platform unit test runner for the Zentra Inventory workspaces.
// Runs API unit tests and Console unit tests in sequence and reports a summary.
// Integration tests that need PostgreSQL are skipped unless ZENTRA_INTEGRATION_TEST=true.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const suites = [
  { name: 'api', args: ['run', 'test', '--workspace', '@zentra/api'] },
  { name: 'console', args: ['run', 'test', '--workspace', '@zentra/console'] },
];
const only = process.argv.slice(2);
const failed = [];
for (const suite of suites) {
  if (only.length && !only.includes(suite.name)) continue;
  console.log(`\n=== ${suite.name} unit tests ===`);
  const result = spawnSync(npm, suite.args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', env: process.env });
  if (result.status !== 0) failed.push(suite.name);
}
if (failed.length) { console.error(`\nFailed suites: ${failed.join(', ')}`); process.exit(1); }
console.log('\nAll unit test suites passed.');
