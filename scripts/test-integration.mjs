#!/usr/bin/env node
// Runs the PostgreSQL integration suite (every apps/api test file gets its own
// freshly migrated database) against two throw-away local PostgreSQL clusters.
//
//   npm run test:integration                 # all files
//   npm run test:integration -- orders.test.ts
//
// Requires PostgreSQL server binaries (initdb, pg_ctl). They are looked up in
// PG_BIN, PATH and the usual Debian/Ubuntu/Homebrew locations. The clusters
// listen on 127.0.0.1:54339 and 127.0.0.1:54332 only, use trust auth for the
// local "zentra" role, and are deleted afterwards (unless --keep).
import { spawnSync, spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const keep = args.includes('--keep');
const only = args.find(a => a.endsWith('.test.ts'));
const exe = n => (process.platform === 'win32' ? n + '.exe' : n);

function findPgBin() {
  const candidates = [];
  if (process.env.PG_BIN) candidates.push(process.env.PG_BIN);
  candidates.push(...(process.env.PATH ?? '').split(delimiter));
  for (const base of ['/usr/lib/postgresql', 'C:\\Program Files\\PostgreSQL']) {
    if (existsSync(base)) for (const v of readdirSync(base).sort().reverse()) candidates.push(join(base, v, 'bin'));
  }
  candidates.push('/opt/homebrew/bin', '/usr/local/bin');
  return candidates.find(d => d && existsSync(join(d, exe('initdb'))) && existsSync(join(d, exe('pg_ctl'))));
}
const bin = findPgBin();
if (!bin) {
  console.error('PostgreSQL server binaries (initdb, pg_ctl) not found. Install PostgreSQL 15+ or set PG_BIN.');
  process.exit(2);
}
const fixtureRoot = join(root, '.local', 'pg-fixture-' + Date.now());
const ports = [54339, 54332];
const run = (cmd, a) => { const r = spawnSync(join(bin, exe(cmd)), a, { stdio: 'inherit' }); if (r.status !== 0) throw new Error(cmd + ' failed'); };
let code = 1;
await mkdir(fixtureRoot, { recursive: true });
const started = [];
try {
  for (const port of ports) {
    const dir = join(fixtureRoot, 'pg-' + port);
    run('initdb', ['-D', dir, '-U', 'zentra', '--auth=trust', '-E', 'UTF8', '--no-locale', '-N']);
    const opts = '-p ' + port + ' -c listen_addresses=127.0.0.1 -c fsync=off -c synchronous_commit=off -c max_connections=200' + (process.platform === 'win32' ? '' : ' -k ' + JSON.stringify(dir));
    run('pg_ctl', ['-D', dir, '-o', opts, '-l', join(dir, 'server.log'), '-w', 'start']);
    started.push(dir);
  }
  const targets = join(fixtureRoot, 'suite-targets.json');
  await writeFile(targets, JSON.stringify({ format: 'zn-api-suite-targets-v1', fixtureRoot, targets: ports.map(port => ({ url: 'postgresql://zentra@127.0.0.1:' + port + '/postgres', port, directory: join(fixtureRoot, 'pg-' + port), syntheticOnly: true })) }, null, 2));
  code = await new Promise(done => spawn(process.execPath, [join(root, 'scripts/api-test-suite.mjs'), targets, ...(only ? [only] : [])], { stdio: 'inherit', cwd: root }).on('close', done));
} catch (error) {
  console.error(error.message);
} finally {
  for (const dir of started) spawnSync(join(bin, exe('pg_ctl')), ['-D', dir, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' });
  if (!keep && code === 0) await rm(fixtureRoot, { recursive: true, force: true });
  else console.log('Fixture kept for inspection: ' + fixtureRoot);
}
process.exit(code ?? 1);
