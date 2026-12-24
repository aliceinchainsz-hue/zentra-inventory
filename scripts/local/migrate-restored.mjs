import path from 'node:path';
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';
import { loadProfile, apiEnvironment, codeRoot } from './profile.mjs';

const unavailable = () => new Error('RESTORE_MIGRATION_UNAVAILABLE');

// Only absence permits another layout. Reject links (including Windows junctions)
// and non-regular files before handing the child its database environment.
function localPath(relative, {optional = false, directory = false} = {}) {
  const file = path.join(codeRoot, relative);
  let current = codeRoot;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    const stat = lstatSync(current, {throwIfNoEntry: false});
    if (!stat && optional) return undefined;
    if (!stat || stat.isSymbolicLink()) throw unavailable();
    if (current !== file || directory) {
      if (!stat.isDirectory()) throw unavailable();
    } else if (!stat.isFile() || stat.nlink !== 1) throw unavailable();
  }
  if (path.relative(file, realpathSync(file)) !== '') throw unavailable();
  return file;
}

function readJson(relative) {
  try { return JSON.parse(readFileSync(localPath(relative), 'utf8')); }
  catch { throw unavailable(); }
}

function migrationArgs(env) {
  const compiled = localPath('apps/api/dist/migrate.js', {optional: true});
  if (compiled) return [compiled];

  const source = localPath('apps/api/src/migrate.ts');
  const nested = 'apps/api/node_modules/tsx', root = 'node_modules/tsx';
  const pkg = localPath(nested, {optional: true, directory: true}) ? nested : root;
  const packages = readJson('package-lock.json')?.packages;
  const pin = readJson('apps/api/package.json')?.devDependencies?.tsx;
  const installed = readJson(pkg + '/package.json');
  // npm can hoist the API's exact dependency to the workspace root.
  const locked = packages?.[pkg] ?? packages?.[root];
  if (!pin || pin !== packages?.['apps/api']?.devDependencies?.tsx || pin !== locked?.version ||
      installed?.name !== 'tsx' || installed.version !== pin) throw unavailable();

  const loader = localPath(pkg + '/dist/loader.mjs');
  env.TSX_TSCONFIG_PATH = localPath('apps/api/tsconfig.json');
  return ['--import', pathToFileURL(loader).href, source];
}

const profile = await loadProfile(process.argv[2]), name = process.argv[3];
if (!/^nhinv_restore_[a-f0-9]{16}$/.test(name)) throw new Error('RESTORED_DATABASE_NAME_REJECTED');
const environment = await apiEnvironment({...profile, database: {...profile.database, name}});
const args = migrationArgs(environment);
await new Promise((done, fail) => {
  const child = spawn(process.execPath, args, {
    windowsHide: true, cwd: codeRoot, env: environment, stdio: ['ignore', 'inherit', 'inherit'],
  });
  child.once('error', () => fail(unavailable()));
  child.once('close', code => code === 0 ? done() : fail(new Error('RESTORE_MIGRATION_FAILED')));
});
