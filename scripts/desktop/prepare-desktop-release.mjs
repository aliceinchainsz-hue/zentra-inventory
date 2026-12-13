import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { manifestFormat, sha256, normalized, relativeFile, validateManifest, scanArtifactTree, runtimeCachePolicyFormat, cacheExtensions } from './desktop-launcher-core.mjs';

// Release authoring reads files only. SYSTEM_IDENTIFIER and migration inventory
// come from root's separately recorded, read-only normal-cluster verification.
assert.equal(process.argv.length, 4);
const input = JSON.parse(await fs.readFile(process.argv[2], 'utf8'));
const output = path.resolve(process.argv[3]), root = path.resolve(input.repoPath);
assert.equal(normalized(output), normalized(relativeFile(root, '.local/desktop-release.json')));
assert.equal(normalized(await fs.realpath(root)), normalized(root));
const { snapshotSources } = await import(pathToFileURL(path.join(root, 'scripts/source-snapshot.mjs')).href);
const source = await snapshotSources(root); assert.equal(source.digest, input.sourceDigest); assert.equal(source.fileCount, input.sourceFileCount);
assert.equal(input.storeSourceDigest, source.digest);
const consoleDist = `apps/console/.next-acceptance/${input.consoleRunId}`, storeDist = `.acceptance/${input.storeRunId}/store`;
const runtimeCache = { format: runtimeCachePolicyFormat, directory: `${consoleDist}/server/route-cache`, allowedExtensions: [...cacheExtensions], maximumFiles: 512, maximumBytes: 67108864 };
const files = new Set(['scripts/source-snapshot.mjs', 'scripts/owned-service.mjs', 'scripts/owned-service-entry.mjs', 'scripts/owned-service-control.mjs']);
for (const entry of await fs.readdir(relativeFile(root, consoleDist), { withFileTypes: true })) {
  assert.ok(!entry.isSymbolicLink());
  // Next's operational traces/cache are mutable and are not release runtime.
  // All root JSON/JS manifests and BUILD_ID are immutable runtime inputs.
  if (entry.isFile() && (entry.name === 'BUILD_ID' || /\.(?:json|js)$/.test(entry.name))) files.add(`${consoleDist}/${entry.name}`);
}
const serverRoot = relativeFile(root, `${consoleDist}/server`);
const serverScan = await scanArtifactTree(serverRoot, { excludedRelativeRoots: ['route-cache'], runtimeCachePolicy: { ...runtimeCache, directory: path.join(serverRoot, 'route-cache') } });
for (const file of Object.keys(serverScan.files)) files.add(`${consoleDist}/server/${file}`);
for (const relative of [`${consoleDist}/static`, storeDist]) for (const file of Object.keys((await scanArtifactTree(relativeFile(root, relative))).files)) files.add(`${relative}/${file}`);
if (input.desktopIcon) files.add(input.desktopIcon);
const artifacts = [];
for (const file of [...files].sort()) {
  const resolved = relativeFile(root, file), stat = await fs.lstat(resolved); assert.ok(stat.isFile() && !stat.isSymbolicLink()); assert.equal(normalized(await fs.realpath(resolved)), normalized(resolved));
  const bytes = await fs.readFile(resolved); artifacts.push({ path: file, bytes: bytes.length, sha256: sha256(bytes) });
}
const manifest = {
  format: manifestFormat, releaseId: input.releaseId, createdAt: new Date().toISOString(), repoPath: root,
  profile: { kind: 'normal-local', databaseName: 'zentra', databaseHost: '127.0.0.1', databasePort: 54329, dataDirectory: '.local/pgdata', systemIdentifier: input.systemIdentifier },
  source: { digest: source.digest, fileCount: source.fileCount },
  console: { runId: input.consoleRunId, distDirectory: consoleDist, buildId: input.consoleBuildId, identity: { app: 'zentra-console', runId: input.consoleRunId, apiBase: 'http://127.0.0.1:4100/api', sourceDigest: source.digest } },
  store: { runId: input.storeRunId, distDirectory: storeDist, identity: { app: 'zentra-store', runId: input.storeRunId, apiBase: 'http://127.0.0.1:4100/api', sourceDigest: input.storeSourceDigest } },
  pg: { version: '18', binDirectory: '.local/pgsql/bin', postgresSha256: sha256(await fs.readFile(relativeFile(root, '.local/pgsql/bin/postgres.exe'))), pgCtlSha256: sha256(await fs.readFile(relativeFile(root, '.local/pgsql/bin/pg_ctl.exe'))), controlDataSha256: sha256(await fs.readFile(relativeFile(root, '.local/pgsql/bin/pg_controldata.exe'))) },
  nodeExecutablePath: process.execPath, nodeExecutableSha256: sha256(await fs.readFile(process.execPath)), normalEnvironment: { path: 'apps/api/.env', sha256: sha256(await fs.readFile(relativeFile(root, 'apps/api/.env'))) },
  artifacts, artifactTrees: [`${consoleDist}/server`, `${consoleDist}/static`, storeDist], runtimeCache, runtimeCacheAtAuthoring: { at: new Date().toISOString(), ...serverScan.runtimeCache, pathValidation: serverScan.pathValidation }, migrations: input.migrations, paymentMode: 'test', externalWrites: { trendyol: false, production: false, orderIngest: false },
  ...(input.reuseReceipt ? { reuseReceipt: input.reuseReceipt } : {}), ...(input.desktopIcon ? { desktopIcon: input.desktopIcon } : {}),
};
validateManifest(manifest);
assert.deepEqual(JSON.parse(await fs.readFile(relativeFile(root, `${consoleDist}/server/app/api/e2e-identity.body`), 'utf8')), manifest.console.identity);
assert.deepEqual(JSON.parse(await fs.readFile(relativeFile(root, `${storeDist}/__zentra_e2e.json`), 'utf8')), manifest.store.identity);
assert.equal((await fs.readFile(relativeFile(root, `${consoleDist}/BUILD_ID`), 'utf8')).trim(), manifest.console.buildId);
await fs.writeFile(output, JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
console.log(JSON.stringify({ format: 'zentra-desktop-release-created-v1', path: output, releaseId: manifest.releaseId, sha256: sha256(await fs.readFile(output)), sourceDigest: source.digest, artifactCount: artifacts.length, sqlWrites: false, openedBrowser: false }));
