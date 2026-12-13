import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawnOwnedService, stopOwnedService, ownedServiceIsClosed } from './owned-service.mjs';
import { snapshotSources } from './source-snapshot.mjs';
import { assertServiceIdentity } from './service-identity.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = /^[0-9a-f]{64}$/;
const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
async function bounded(promise, milliseconds, message) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), milliseconds); })]); }
  finally { clearTimeout(timer); }
}

export function standaloneLaunchSpec(application, port, environment = process.env, project = root) {
  if (!['store', 'console'].includes(application) || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('Invalid owned standalone E2E application or port.');
  if (environment.ZENTRA_ACCEPTANCE_MANAGED === 'true') throw new Error('Managed acceptance already owns its services; standalone startup refused.');
  const buildRunId = environment.ZENTRA_E2E_BUILD_RUN_ID;
  if (buildRunId !== undefined && !uuid.test(buildRunId)) throw new Error('A valid isolated E2E build ID is required.');
  const sampleBuildId = environment.ZENTRA_SAMPLE_BUILD_ID;
  if (sampleBuildId !== undefined) throw new Error('Synthetic previews have their own owned runner; standalone E2E startup refused.');
  const url = `http://127.0.0.1:${port}`;
  const distDir = application === 'store' ? (buildRunId ? path.join('.acceptance', buildRunId, 'store') : 'dist') : (buildRunId ? path.join('.next-acceptance', buildRunId) : '.next');
  const cwd = application === 'console' ? path.join(project, 'apps/console') : project;
  const args = application === 'console' ? ['--hostname', '127.0.0.1', '--port', String(port)] : ['--host', '127.0.0.1', '--port', String(port), '--strictPort', '--outDir', distDir];
  let expectedIdentity = null;
  if (buildRunId) {
    if (environment.NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID !== buildRunId || !digest.test(environment.NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST ?? '') || typeof environment.NEXT_PUBLIC_API_URL !== 'string') throw new Error('The isolated build identity is missing or inconsistent.');
    let api;
    try { api = new URL(environment.NEXT_PUBLIC_API_URL); } catch { throw new Error('The isolated E2E API target is invalid.'); }
    if (api.protocol !== 'http:' || api.hostname !== '127.0.0.1' || api.pathname !== '/api' || api.username || api.password || api.search || api.hash) throw new Error('The isolated E2E API target must be a loopback /api URL without credentials.');
    expectedIdentity = { app: application === 'console' ? 'zentra-console' : 'zentra-store', runId: buildRunId, apiBase: environment.NEXT_PUBLIC_API_URL, sourceDigest: environment.NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST };
  }
  return { root: project, application, port, url, cwd, distDir, kind: application === 'console' ? 'next-start' : 'vite-preview', args, expectedIdentity, identityPath: application === 'console' ? '/api/e2e-identity' : '/__zentra_e2e.json' };
}

async function freePort(port) {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', () => reject(new Error(`E2E port ${port} is already used or unavailable; its listener was preserved.`)));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, resolve);
  });
  await new Promise((resolve, reject) => server.close(error => error ? reject(new Error('The E2E port probe could not close.')) : resolve()));
}
async function regular(file, base) {
  const relative = path.relative(base, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('E2E artifact path is outside its owner.');
  for (const current of [base, ...relative.split(path.sep).map((_, index, parts) => path.join(base, ...parts.slice(0, index + 1)))]) {
    if ((await fs.lstat(current)).isSymbolicLink() || !samePath(await fs.realpath(current), current)) throw new Error('Linked E2E ownership or build inputs are refused.');
  }
  if (!(await fs.stat(file)).isFile()) throw new Error('A regular E2E build artifact is required.');
  return fs.readFile(file);
}
export async function ensureOwnedDirectory(project, directory, filesystem = fs) {
  const base = path.resolve(project), target = path.resolve(directory), relative = path.relative(base, target);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('E2E evidence path is outside its owner.');
  const components = [base, ...relative.split(path.sep).map((_, index, parts) => path.join(base, ...parts.slice(0, index + 1)))];
  for (const current of components) {
    let stat;
    try { stat = await filesystem.lstat(current); }
    catch (error) {
      if (error.code !== 'ENOENT' || current === base) throw error;
      await filesystem.mkdir(current); stat = await filesystem.lstat(current);
    }
    if (stat.isSymbolicLink() || !stat.isDirectory() || !samePath(await filesystem.realpath(current), current)) throw new Error('Linked or redirected E2E ownership/evidence directories are refused.');
  }
}
async function buildProbe(spec) {
  const directory = path.join(spec.cwd, spec.distDir);
  if (spec.application === 'store') return { path: '/', digest: hash(await regular(path.join(directory, 'index.html'), spec.root)) };
  const buildId = (await regular(path.join(directory, 'BUILD_ID'), spec.root)).toString('utf8').trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(buildId)) throw new Error('The selected Next build ID is invalid.');
  const file = path.join(directory, 'static', buildId, '_buildManifest.js');
  return { path: `/_next/static/${buildId}/_buildManifest.js`, digest: hash(await regular(file, spec.root)) };
}
export async function acquireStandaloneLease(project, application, runId, port) {
  const directory = path.join(project, '.local'); await ensureOwnedDirectory(project, directory);
  const file = path.join(directory, `e2e-owned-${application}.lease.json`);
  const bytes = JSON.stringify({ format: 1, pid: process.pid, runId, application, port, startedAt: new Date().toISOString() });
  let handle;
  try { handle = await fs.open(file, 'wx', 0o600); }
  catch (error) { if (error.code === 'EEXIST') throw new Error('An owned standalone E2E lease exists; its owner must be reviewed. No service was started.'); throw error; }
  try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
  return async () => {
    if ((await regular(file, project)).toString('utf8') !== bytes) throw new Error('E2E lease ownership changed; the lease was preserved.');
    await fs.unlink(file);
  };
}
async function writeArtifacts(directory, summary, text) {
  await ensureOwnedDirectory(root, directory);
  for (const name of ['service.log', 'summary.json']) {
    try { await regular(path.join(directory, name), root); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  await fs.writeFile(path.join(directory, 'service.log'), text, { mode: 0o600 });
  await fs.writeFile(path.join(directory, 'summary.json'), JSON.stringify(summary, null, 2), { mode: 0o600 });
}
export function assertStandaloneResponse(bytes, probe, expectedIdentity, actualIdentity) {
  if (hash(bytes) !== probe.digest) throw new Error('The responding E2E build does not match its selected artifact.');
  if (expectedIdentity) assertServiceIdentity(actualIdentity, expectedIdentity);
}
async function waitHttp(record, spec, probe) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    if (ownedServiceIsClosed(record) || record.child.exitCode !== null || record.child.signalCode !== null) throw new Error('Owned E2E service ended during startup; inspect its retained local log.');
    try {
      const response = await fetch(spec.url + probe.path, { redirect: 'error', signal: AbortSignal.timeout(1500) });
      if (response.ok) {
        const bytes = Buffer.from(await response.arrayBuffer()); let actualIdentity;
        if (spec.expectedIdentity) {
          const identity = await fetch(spec.url + spec.identityPath, { redirect: 'error', signal: AbortSignal.timeout(1500) });
          if (!identity.ok) throw new Error('E2E build identity is unavailable.');
          actualIdentity = await identity.json();
        }
        assertStandaloneResponse(bytes, probe, spec.expectedIdentity, actualIdentity);
        if (ownedServiceIsClosed(record) || record.child.exitCode !== null || record.child.signalCode !== null) throw new Error('Owned E2E service ended during readiness.');
        return;
      }
    } catch { /* A foreign/stale response never satisfies readiness. */ }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Owned E2E build readiness timed out; no foreign service was accepted.');
}

// Public dependency injection is for pure lifecycle tests; production keeps the
// exact ChildProcess record returned by the shared nonce-protected IPC helper.
export async function startStandaloneE2E(application, port, dependencies = {}) {
  const d = { environment: process.env, project: root, runId: randomUUID(), spec: standaloneLaunchSpec, snapshot: snapshotSources, probePort: freePort,
    acquireLease: acquireStandaloneLease, buildProbe, spawn: spawnOwnedService, stop: stopOwnedService, closed: ownedServiceIsClosed, waitHttp,
    prepareArtifacts: ensureOwnedDirectory, writeArtifacts, ...dependencies };
  const spec = d.spec(application, port, d.environment, d.project);
  const before = await d.snapshot(spec.root);
  if (spec.expectedIdentity && spec.expectedIdentity.sourceDigest !== before.digest) throw new Error('Current E2E source does not match the isolated build; no service was started.');
  const release = await d.acquireLease(spec.root, application, d.runId, port);
  const directory = path.join(spec.root, '.local', 'e2e-owned-artifacts', d.runId);
  const summary = { format: 1, application, port, runId: d.runId, buildRunId: spec.expectedIdentity?.runId ?? null, sourceDigest: before.digest, buildVerification: spec.expectedIdentity ? 'isolated-current-source-identity' : 'selected-existing-build-artifact', control: 'private-ipc', status: 'starting', forcedTermination: false };
  let record, text = '', cleanup;
  const close = () => cleanup ??= (async () => {
    const failures = [];
    if (record) {
      // A child can set exitCode before its stdio close event. Latch this before
      // calling stop: physical close can release our lease but is not proof of
      // a requested graceful shutdown. Keep the exact owned drain path intact.
      const exitedBeforeStop = record.child.exitCode !== null || record.child.signalCode !== null;
      if (exitedBeforeStop) failures.push('Owned service exited before its requested shutdown.');
      try { await d.stop(record); summary.status = exitedBeforeStop ? 'unexpected-exit' : 'gracefully-closed'; }
      catch { failures.push('Owned service shutdown failed.'); summary.status = exitedBeforeStop ? 'unexpected-exit' : 'shutdown-unconfirmed'; }
    }
    let closed = !record;
    if (record) try { closed = d.closed(record); } catch { failures.push('Service ownership could not be confirmed.'); }
    if (closed) try { await release(); summary.leaseReleased = true; } catch { failures.push('Ownership changed; E2E lease preserved.'); }
    else { summary.leasePreserved = true; failures.push('Owned E2E service remains unconfirmed; lease and process preserved. No forced termination attempted.'); }
    try { if ((await d.snapshot(spec.root)).digest !== before.digest) failures.push('E2E source changed during this run.'); } catch { failures.push('Final E2E source verification failed.'); }
    try { await d.writeArtifacts(directory, summary, text); } catch { failures.push('Retained local E2E evidence could not be written.'); }
    if (failures.length) throw new Error(failures.join(' '));
  })();
  try {
    await d.prepareArtifacts(spec.root, directory); await d.probePort(port); const probe = await d.buildProbe(spec);
    record = d.spawn({ root: spec.root, runId: d.runId, name: `standalone-${application}`, kind: spec.kind, args: spec.args, cwd: spec.cwd, env: { ...d.environment } });
    summary.pid = record.child.pid;
    const capture = value => { if (text.length < 1_048_576) text += String(value).slice(0, 1_048_576 - text.length); };
    record.child.stdout.on('data', capture); record.child.stderr.on('data', capture);
    await bounded(record.ready, 30000, 'Owned E2E control readiness timed out; no forced termination attempted.');
    await d.waitHttp(record, spec, probe);
    if (d.closed(record)) throw new Error('Owned E2E service ended before tests began.');
    summary.status = 'ready'; await d.writeArtifacts(directory, summary, text);
    return close;
  } catch (error) {
    try { await close(); } catch (cleanupError) { throw new AggregateError([error, cleanupError], 'Standalone E2E startup/cleanup failed; inspect retained local evidence. No forced termination attempted.'); }
    throw error;
  }
}

// Installed Playwright supports an awaited teardown function returned by setup.
export default async function setup(config) {
  const options = config.metadata?.zentraOwnedE2E;
  if (!options || Object.keys(options).sort().join(',') !== 'application,port') throw new Error('Owned E2E setup metadata is missing or malformed.');
  return startStandaloneE2E(options.application, options.port);
}
