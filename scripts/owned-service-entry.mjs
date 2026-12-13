import path from 'node:path';
import { existsSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { installOwnedServiceControl } from './owned-service-control.mjs';

const descriptor = JSON.parse(process.argv[2] ?? 'null');
if (!process.connected || descriptor?.protocol !== 'zentra-owned-service-v1' || !descriptor.runId || !descriptor.nonce || !/^[a-z][a-z0-9-]{0,63}$/.test(descriptor.name)
  || !path.isAbsolute(descriptor.root) || !Array.isArray(descriptor.args) || descriptor.args.some(value => typeof value !== 'string')) throw new Error('Owned-service entry requires its parent IPC channel and identity.');
const control = installOwnedServiceControl(process, descriptor);
const importFile = file => import(pathToFileURL(path.join(descriptor.root, file)).href);
let phase = 'validate-entry';

try {
  if (descriptor.kind === 'api'||descriptor.kind === 'api-compiled') {
    if (descriptor.args.length) throw new Error('API entry does not accept arguments.');
    process.env.ZENTRA_NO_LISTEN = 'true';
    phase = 'load-api';
    const { bootstrap } = await importFile(descriptor.kind==='api-compiled'?'apps/api/dist/main.js':'apps/api/src/main.ts');
    phase = 'bootstrap-api';
    const fixture=process.env.ZENTRA_V2_REAL_FIXTURE?await(await importFile('apps/api/test/fixtures/acceptance-v2.ts')).acceptanceV2(descriptor.root,descriptor.runId,process.env.ZENTRA_V2_REAL_FIXTURE):undefined;
    let app;try{app = await bootstrap(undefined,fixture?{approvedReadPort:fixture.port}:{});}catch(error){await fixture?.close();throw error;}
    phase = 'register-api-close';
    control.register(async() => {await app.close();await fixture?.close();});
  } else if (descriptor.kind === 'vite-preview') {
    phase = 'validate-vite-options';
    const options = new Map();
    for (let index = 0; index < descriptor.args.length; index++) {
      const key = descriptor.args[index];
      if (options.has(key) || !['--host', '--port', '--strictPort', '--outDir'].includes(key)) throw new Error('Unsupported owned Vite preview option.');
      if (key === '--strictPort') options.set(key, true);
      else { const value = descriptor.args[++index]; if (!value || value.startsWith('--')) throw new Error('Missing owned Vite preview option.'); options.set(key, value); }
    }
    const port = Number(options.get('--port'));
    if (options.get('--host') !== '127.0.0.1' || options.get('--strictPort') !== true || !Number.isSafeInteger(port) || port < 1 || port > 65535 || typeof options.get('--outDir') !== 'string') throw new Error('Owned Vite preview must use an explicit loopback strict port and build directory.');
    process.argv = [process.execPath, path.join(descriptor.root, 'node_modules/vite/bin/vite.js'), 'preview', ...descriptor.args];
    phase = 'load-vite';
    const { preview } = await importFile('node_modules/vite/dist/node/index.js');
    phase = 'start-vite-preview';
    const server = await preview({ root: descriptor.root, build: { outDir: options.get('--outDir') }, preview: { host: '127.0.0.1', port, strictPort: true } });
    server.printUrls();
    control.register(() => server.close());
  } else if (descriptor.kind === 'next-start') {
    // Execute the normal installed CLI. Its SIGINT handler closes pending HTTP
    // requests, Next resources and traces before voluntary process.exit(130).
    // Emit only inside this owned process; do not send an OS/console signal.
    // npm workspaces normally hoist next to the repository root; a console-local install wins.
    const local = path.join(descriptor.root, 'apps/console/node_modules/next/dist/bin/next');
    const entry = existsSync(local) ? local : path.join(descriptor.root, 'node_modules/next/dist/bin/next');
    process.argv = [process.execPath, entry, 'start', ...descriptor.args];
    phase = 'load-next-cli';
    await import(pathToFileURL(entry).href);
    phase = 'wait-next-cli-shutdown-handler';
    let registered = false;
    const register = () => {
      if (registered || process.listenerCount('SIGINT') === 0) return;
      registered = true; process.removeListener('newListener', onListener);
      control.register(() => {
        if (!process.listenerCount('SIGINT')) throw new Error('Next CLI graceful handler is unavailable.');
        process.emit('SIGINT', 'SIGINT');
        // Next owns asynchronous completion and process exit. Keep IPC alive
        // until that actual exit; the parent never treats an emit as stopped.
        return new Promise(() => {});
      });
    };
    const onListener = event => { if (event === 'SIGINT') queueMicrotask(register); };
    process.on('newListener', onListener); register();
  } else if (descriptor.kind === 'module') {
    if (descriptor.args[0] !== 'scripts/sample-preview-expiry.mjs') throw new Error('Unrecognized owned service module.');
    const entry = path.join(descriptor.root, descriptor.args[0]);
    process.argv = [process.execPath, entry, ...descriptor.args.slice(1)];
    phase = 'load-owned-worker';
    const worker = await import(pathToFileURL(entry).href);
    phase = 'register-worker-shutdown';
    if (typeof worker.shutdownOwnedService !== 'function') throw new Error('Owned worker must export awaited shutdownOwnedService.');
    control.register(() => worker.shutdownOwnedService());
  } else throw new Error('Unrecognized owned-service kind.');
} catch (error) {
  const names = new Set(['Error','TypeError','SyntaxError','ReferenceError','RangeError','AggregateError','ZodError']);
  const errorName = names.has(error?.name) ? error.name : 'UnknownError';
  const codes = new Set(['EADDRINUSE','EACCES','ENOENT','ECONNREFUSED','ETIMEDOUT','ERR_MODULE_NOT_FOUND','ERR_MODULE_NOT_FOUND','ERR_UNKNOWN_FILE_EXTENSION']);
  const code = codes.has(error?.code) || /^[0-9A-Z]{5}$/.test(String(error?.code)) ? String(error.code) : 'unclassified';
  console.error(`${descriptor.name} owned initialization failed: phase=${phase}, class=${errorName}, code=${code}. No forced termination attempted. Raw messages, environment and stack omitted.`);
  process.exitCode = 1;
  if (process.connected) process.send({ protocol: descriptor.protocol, type: 'error', runId: descriptor.runId, name: descriptor.name, nonce: descriptor.nonce, pid: process.pid }, () => {});
  // Do not exit()/kill a possibly partly initialized service. The parent marks
  // a remaining child as blocked, retains ownership evidence and stops the run.
}
