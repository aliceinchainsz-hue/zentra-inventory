import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { e2eArtifactsDirectory, standaloneE2ELifecycle, validatedE2EPort } from './e2e-config.ts'
import { standaloneLaunchSpec, startStandaloneE2E, assertStandaloneResponse, ensureOwnedDirectory } from './e2e-owned-setup.mjs'
import { trackOwnedService, stopOwnedService, ownedServiceIsClosed } from './owned-service.mjs'

test('E2E ports use safe defaults and accept integer port boundaries', () => {
  assert.equal(validatedE2EPort(undefined, 4173, 'STORE_PORT'), 4173)
  assert.equal(validatedE2EPort('1', 4173, 'STORE_PORT'), 1)
  assert.equal(validatedE2EPort('65535', 3000, 'CONSOLE_PORT'), 65535)
  assert.equal(validatedE2EPort('49349', 3000, 'CONSOLE_PORT'), 49349)
})

test('invalid E2E ports fail before a server command can be constructed', () => {
  for (const raw of ['', ' ', '3000 ', ' 3000', '0', '-1', '65536', '3000.5', '3e3', '0xBB8', 'NaN', 'Infinity', '3000 && echo unsafe']) {
    assert.throws(() => validatedE2EPort(raw, 3000, 'CONSOLE_PORT'), /CONSOLE_PORT must be an integer port/)
  }
  for (const fallback of [0, -1, 65536, 3000.5, NaN]) {
    assert.throws(() => validatedE2EPort(undefined, fallback, 'PORT'))
    assert.throws(() => standaloneE2ELifecycle('console', fallback))
  }
})

test('standalone entries own their services and launch the chosen actual strict port without Playwright webServer', () => {
  const store = standaloneE2ELifecycle('store', 49348)
  assert.equal(store.globalSetup, './scripts/e2e-owned-setup.mjs')
  assert.deepEqual(store.metadata, { zentraOwnedE2E: { application: 'store', port: 49348 } })
  assert.equal(Object.hasOwn(store, 'webServer'), false)
  const storeSpec = standaloneLaunchSpec('store', 49348, {})
  assert.equal(storeSpec.url, 'http://127.0.0.1:49348')
  assert.deepEqual(storeSpec.args, ['--host', '127.0.0.1', '--port', '49348', '--strictPort', '--outDir', 'dist'])
  const consoleServer = standaloneE2ELifecycle('console', 49349)
  assert.equal(consoleServer.globalSetup, '../../scripts/e2e-owned-setup.mjs')
  assert.deepEqual(consoleServer.metadata, { zentraOwnedE2E: { application: 'console', port: 49349 } })
  assert.equal(Object.hasOwn(consoleServer, 'webServer'), false)
  const consoleSpec = standaloneLaunchSpec('console', 49349, {})
  assert.equal(consoleSpec.url, 'http://127.0.0.1:49349')
  assert.equal(consoleSpec.kind, 'next-start')
  assert.deepEqual(consoleSpec.args, ['--hostname', '127.0.0.1', '--port', '49349'])
})

test('managed artifacts stay inside the supplied absolute run directory', () => {
  const base = resolve('.local/acceptance-artifacts/run-one')
  assert.equal(e2eArtifactsDirectory(base, 'store', 'unused'), join(base, 'store'))
  assert.equal(e2eArtifactsDirectory(base, 'console', 'unused'), join(base, 'console'))
  assert.equal(e2eArtifactsDirectory(undefined, 'store', '.local/acceptance-artifacts/store'), '.local/acceptance-artifacts/store')
  for (const invalid of ['', '.local/artifacts', '../other-run']) {
    assert.throws(() => e2eArtifactsDirectory(invalid, 'store', 'unused'), /absolute directory/)
  }
})

// All lifecycle dependencies below are fake. No listener, process, database,
// filesystem mutation, HTTP request or build is created by these tests.
function fakeLifecycle(overrides = {}) {
  const calls = [], child = new EventEmitter(), state = { releases: 0, writes: [], spec: null }
  Object.assign(child, { pid: 1234, connected: true, exitCode: null, signalCode: null, stdout: new EventEmitter(), stderr: new EventEmitter(), kill() { assert.fail('No force fallback is permitted.') } })
  child.send = (message, callback) => {
    calls.push(['stop', message])
    child.emit('message', { ...message, type: 'stopping' }); callback()
    queueMicrotask(() => { child.exitCode = 130; child.emit('close', 130, null) })
  }
  const identity = { runId: 'pure-run', name: 'standalone-console', nonce: 'pure-private-channel', kind: 'next-start' }
  const record = trackOwnedService(child, identity)
  const dependencies = {
    environment: {}, project: resolve('pure-fake-root'), runId: identity.runId,
    snapshot: async () => ({ digest: 'a'.repeat(64) }),
    acquireLease: async () => { calls.push(['lease']); return async () => { calls.push(['release']); state.releases++ } },
    probePort: async port => { calls.push(['port', port]) },
    prepareArtifacts: async () => { calls.push(['artifacts']) },
    buildProbe: async spec => { calls.push(['build', spec.distDir]); return { path: '/fake', digest: 'b'.repeat(64) } },
    spawn: spec => { calls.push(['spawn', spec]); state.spec = spec; queueMicrotask(() => child.emit('message', { ...identity, pid: child.pid, protocol: 'zentra-owned-service-v1', type: 'ready' })); return record },
    stop: stopOwnedService, closed: ownedServiceIsClosed,
    waitHttp: async exact => { assert.equal(exact, record); calls.push(['http']) },
    writeArtifacts: async (_directory, summary, text) => { state.writes.push({ ...summary, text }) },
    ...overrides,
  }
  return { calls, child, record, state, dependencies }
}

test('standalone teardown awaits the exact nonce-protected child close and releases its lease once', async () => {
  const fake = fakeLifecycle(), close = await startStandaloneE2E('console', 49349, fake.dependencies)
  assert.equal(fake.state.spec.args[3], '49349'); assert.equal(fake.state.spec.kind, 'next-start')
  assert.equal(fake.state.releases, 0)
  await Promise.all([close(), close()])
  assert.equal(fake.calls.filter(([name]) => name === 'stop').length, 1)
  assert.equal(fake.state.releases, 1); assert.equal(ownedServiceIsClosed(fake.record), true)
  assert.equal(fake.state.writes.at(-1).status, 'gracefully-closed')
})

test('an occupied port is refused before spawning and its owner is untouched', async () => {
  const fake = fakeLifecycle({ probePort: async () => { throw new Error('E2E port is already used; listener preserved.') } })
  await assert.rejects(() => startStandaloneE2E('console', 49349, fake.dependencies), /already used/)
  assert.equal(fake.calls.some(([name]) => name === 'spawn'), false); assert.equal(fake.state.releases, 1)
  assert.equal(fake.child.sent, undefined)
})

test('partial readiness failure drains its already-owned child before releasing the lease', async () => {
  const fake = fakeLifecycle({ waitHttp: async () => { throw new Error('wrong selected build') } })
  await assert.rejects(() => startStandaloneE2E('console', 49349, fake.dependencies), /wrong selected build/)
  assert.equal(fake.calls.filter(([name]) => name === 'stop').length, 1)
  assert.equal(fake.state.releases, 1); assert.equal(ownedServiceIsClosed(fake.record), true)
})

test('shutdown timeout retains its lease and process with no force or retry fallback', async () => {
  const fake = fakeLifecycle({ stop: record => stopOwnedService(record, { timeoutMs: 10 }) })
  fake.child.send = (message, callback) => { fake.calls.push(['stop', message]); callback() }
  const close = await startStandaloneE2E('console', 49349, fake.dependencies)
  await assert.rejects(close, /process preserved/)
  assert.equal(fake.state.releases, 0); assert.equal(ownedServiceIsClosed(fake.record), false)
  assert.equal(fake.state.writes.at(-1).leasePreserved, true)
  await assert.rejects(close, /process preserved/); assert.equal(fake.calls.filter(([name]) => name === 'stop').length, 1)
})

test('unknown ownership is refused and its lease retained without signalling', async () => {
  let teardown = false
  const fake = fakeLifecycle({ stop: async () => { throw new Error('unowned') }, closed: () => { if (teardown) throw new Error('unowned'); return false } })
  const close = await startStandaloneE2E('console', 49349, fake.dependencies)
  teardown = true
  await assert.rejects(close, /lease and process preserved/)
  assert.equal(fake.state.releases, 0); assert.equal(fake.calls.some(([name]) => name === 'stop'), false)
})

test('selected artifact and isolated source/run identity must both match without network calls', () => {
  const bytes = Buffer.from('real selected build'), probe = { digest: createHash('sha256').update(bytes).digest('hex') }
  const identity = { app: 'zentra-console', runId: 'reviewed-run', apiBase: 'http://127.0.0.1:4100/api', sourceDigest: 'a'.repeat(64) }
  assert.doesNotThrow(() => assertStandaloneResponse(bytes, probe, identity, { ...identity }))
  assert.throws(() => assertStandaloneResponse(Buffer.from('stale build'), probe, identity, identity), /selected artifact/)
  assert.throws(() => assertStandaloneResponse(bytes, probe, identity, { ...identity, runId: 'foreign' }), /runId/)
  assert.throws(() => assertStandaloneResponse(bytes, probe, identity, { ...identity, sourceDigest: 'b'.repeat(64) }), /sourceDigest/)
  assert.doesNotThrow(() => assertStandaloneResponse(bytes, probe, null, undefined))
})

test('redirected evidence ancestors are refused before any descendant mkdir or write', async () => {
  const base = resolve('pure-fake-root'), parent = join(base, '.local', 'e2e-owned-artifacts'), leaf = join(parent, 'pure-run')
  const made = [], filesystem = {
    lstat: async file => ({ isSymbolicLink: () => file === parent, isDirectory: () => true }),
    realpath: async file => file,
    mkdir: async file => { made.push(file) },
  }
  await assert.rejects(() => ensureOwnedDirectory(base, leaf, filesystem), /redirected/)
  assert.equal(made.length, 0)
  await assert.rejects(() => ensureOwnedDirectory(base, resolve('outside-fake-root'), filesystem), /outside its owner/)
  assert.equal(made.length, 0)
  await assert.rejects(() => ensureOwnedDirectory(base, leaf, { ...filesystem, lstat: async () => ({ isSymbolicLink: () => false, isDirectory: () => true }), realpath: async file => file === parent ? resolve('foreign-redirect') : file }), /redirected/)
  assert.equal(made.length, 0)
})

test('new evidence components are created one at a time only after their parent ownership is verified', async () => {
  const base = resolve('pure-fake-root'), target = join(base, '.local', 'e2e-owned-artifacts', 'pure-run'), existing = new Set([base]), made = []
  const filesystem = {
    lstat: async file => { if (!existing.has(file)) throw Object.assign(new Error('not found'), { code: 'ENOENT' }); return { isSymbolicLink: () => false, isDirectory: () => true } },
    realpath: async file => file,
    mkdir: async file => { assert.equal(existing.has(resolve(file, '..')), true); existing.add(file); made.push(file) },
  }
  await ensureOwnedDirectory(base, target, filesystem)
  assert.deepEqual(made, [join(base, '.local'), join(base, '.local', 'e2e-owned-artifacts'), target])
})

test('an unexpected exit fails teardown but an actually closed service can release its own lease', async () => {
  const fake = fakeLifecycle(), close = await startStandaloneE2E('console', 49349, fake.dependencies)
  fake.child.exitCode = 0; fake.child.emit('close', 0, null)
  await assert.rejects(close, /shutdown failed/)
  assert.equal(fake.state.releases, 1); assert.equal(fake.calls.some(([name]) => name === 'stop'), false)
})

test('exitCode before the close event still fails honestly and releases only after physical close without a signal', async () => {
  const fake = fakeLifecycle()
  fake.dependencies.stop = record => {
    // Exercise the real shared helper's exitCode fast path before emitting the
    // close event; the old wrapper would falsely label this graceful success.
    const stopping = stopOwnedService(record, { timeoutMs: 1000 })
    assert.equal(ownedServiceIsClosed(record), false)
    assert.equal(fake.state.releases, 0)
    queueMicrotask(() => record.child.emit('close', 0, null))
    return stopping
  }
  const close = await startStandaloneE2E('console', 49349, fake.dependencies)
  fake.child.exitCode = 0
  assert.equal(ownedServiceIsClosed(fake.record), false)
  await assert.rejects(close, /exited before its requested shutdown/)
  assert.equal(fake.calls.some(([name]) => name === 'stop'), false)
  assert.equal(fake.state.releases, 1); assert.equal(ownedServiceIsClosed(fake.record), true)
  assert.equal(fake.state.writes.at(-1).status, 'unexpected-exit')
  assert.equal(fake.state.writes.at(-1).leaseReleased, true)
  assert.notEqual(fake.state.writes.at(-1).status, 'gracefully-closed')
})

test('log write failure does not prevent confirmed shutdown or own lease release', async () => {
  let writes = 0
  const fake = fakeLifecycle({ writeArtifacts: async () => { if (++writes > 1) throw new Error('injected log write failure') } })
  const close = await startStandaloneE2E('console', 49349, fake.dependencies)
  await assert.rejects(close, /evidence could not be written/)
  assert.equal(fake.state.releases, 1); assert.equal(ownedServiceIsClosed(fake.record), true)
})

test('managed mode and stale isolated build identities fail before taking a lease or spawning', async () => {
  assert.throws(() => standaloneLaunchSpec('console', 49349, { ZENTRA_ACCEPTANCE_MANAGED: 'true' }), /already owns/)
  const id = 'c9fc1a97-8ebc-4077-9668-708aec00bb4e'
  const environment = { ZENTRA_E2E_BUILD_RUN_ID: id, NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID: id, NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST: 'c'.repeat(64), NEXT_PUBLIC_API_URL: 'http://127.0.0.1:4100/api' }
  const fake = fakeLifecycle({ environment })
  await assert.rejects(() => startStandaloneE2E('console', 49349, fake.dependencies), /does not match the isolated build/)
  assert.equal(fake.calls.length, 0)
  assert.throws(() => standaloneLaunchSpec('console', 49349, { ...environment, NEXT_PUBLIC_ZENTRA_BUILD_RUN_ID: 'foreign' }), /inconsistent/)
  for (const apiBase of ['https://127.0.0.1:4100/api', 'http://example.com/api', 'http://user:secret@127.0.0.1:4100/api', 'http://127.0.0.1:4100/api?key=opaque', 'http://127.0.0.1:4100/api#opaque']) {
    assert.throws(() => standaloneLaunchSpec('console', 49349, { ...environment, NEXT_PUBLIC_API_URL: apiBase }), /loopback \/api/)
  }
  assert.equal(standaloneLaunchSpec('console', 49349, environment).distDir, join('.next-acceptance', id))
  assert.equal(standaloneLaunchSpec('store', 49348, environment).distDir, join('.acceptance', id, 'store'))
})

test('source changes fail final verification after gracefully closing only the owned service', async () => {
  let snapshots = 0
  const fake = fakeLifecycle({ snapshot: async () => ({ digest: (++snapshots === 1 ? 'a' : 'b').repeat(64) }) })
  const close = await startStandaloneE2E('console', 49349, fake.dependencies)
  await assert.rejects(close, /source changed/)
  assert.equal(fake.state.releases, 1); assert.equal(ownedServiceIsClosed(fake.record), true)
})

test('both actual configuration sources omit Playwright webServer and managed mode takes no standalone ownership', async () => {
  for (const file of ['../playwright.config.ts', '../apps/console/playwright.config.ts']) {
    const source = await fs.readFile(new URL(file, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /webServer\s*:/)
    assert.match(source, /managed \? \{\} : standaloneE2ELifecycle/)
  }
})
