#!/usr/bin/env node
// Starts the API and the Console together (cross-platform). Ctrl+C stops both.
import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const children = ['dev:api', 'dev:console'].map(script => {
  const child = spawn(npm, ['run', script], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32' });
  const tag = '[' + script.slice(4) + '] ';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => process.stdout.write(String(chunk).split(/\r?\n/).filter(Boolean).map(line => tag + line).join('\n') + '\n'));
  child.on('exit', code => { console.log(tag + 'exited with ' + code); stop(code ?? 1); });
  return child;
});
let stopping = false;
function stop(code = 0) { if (stopping) return; stopping = true; for (const child of children) child.kill(); setTimeout(() => process.exit(code), 500); }
process.on('SIGINT', () => stop(0)); process.on('SIGTERM', () => stop(0));
