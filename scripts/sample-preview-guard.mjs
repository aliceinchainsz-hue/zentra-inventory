import path from 'node:path';
import { createServer } from 'node:net';

export const SAMPLE_FORMAT = 1;
export const SAMPLE_DATABASE = 'zentra_synthetic_preview_v1';
export const SAMPLE_SCOPE = 'isolated-synthetic';
export const SAMPLE_PORTS = [4102, 4174, 3002];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digest = /^[0-9a-f]{64}$/i;

export const supervisorPipePath = config => process.platform === 'win32' ? `\\\\.\\pipe\\zentra-synthetic-preview-${config.environmentId}` : path.join(config.sampleRoot, 'supervisor.sock');
export const serializeControlMessage = request => JSON.stringify(request) + '\n';

export function apiTypeScriptEnvironment(env, repoRoot) {
  // TSX chooses a cwd-level configuration once. Dynamic API imports require the API's decorator config.
  return { ...env, TSX_TSCONFIG_PATH: path.resolve(repoRoot, 'apps/api/tsconfig.json') };
}

export function assertFailedEmptyMarker(marker, config) {
  if (!marker || marker.format !== SAMPLE_FORMAT || marker.scope !== SAMPLE_SCOPE || marker.databaseName !== SAMPLE_DATABASE || marker.environmentId !== config.environmentId || marker.seedStatus !== 'failed' || marker.seedManifest !== null) throw new Error('Recovery requires the exact owned failed seed with no completed manifest.');
  return marker;
}

export function validateDatabaseTarget(raw, name = SAMPLE_DATABASE) {
  if (name !== SAMPLE_DATABASE) throw new Error('Only the named persistent synthetic database is permitted.');
  let url;
  try { if (typeof raw !== 'string') throw new Error(); url = new URL(raw); } catch { throw new Error('Synthetic database URL is invalid.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || url.hostname !== '127.0.0.1' || url.port !== '54329' || url.pathname !== `/${name}` || !url.username || !url.password || url.search || url.hash) throw new Error('Synthetic database must be the dedicated authenticated loopback target.');
  return url;
}

export function validateConfig(config, repoRoot) {
  if (!config || typeof config !== 'object' || config.format !== SAMPLE_FORMAT || config.scope !== SAMPLE_SCOPE || !uuid.test(config.environmentId ?? '') || !uuid.test(config.buildRunId ?? '') || config.databaseName !== SAMPLE_DATABASE) throw new Error('Synthetic environment identity is invalid.');
  validateDatabaseTarget(config.databaseUrl, config.databaseName);
  const sampleRoot = path.resolve(repoRoot, '.local', 'synthetic-preview');
  if (path.resolve(config.sampleRoot ?? '') !== sampleRoot) throw new Error('Synthetic private directory is invalid.');
  for (const [key, name] of Object.entries({ setupTokenFile: 'setup-token', accountFile: 'accounts.json', controlTokenFile: 'control-token' })) {
    if (path.resolve(config[key] ?? '') !== path.join(sampleRoot, name)) throw new Error('Synthetic private file path is invalid.');
  }
  if (config.apiUrl !== 'http://localhost:4102/api' || config.storeUrl !== 'http://localhost:4174' || config.consoleUrl !== 'http://localhost:3002') throw new Error('Synthetic browser URLs must use the isolated localhost cookie hostname and assigned ports.');
  return config;
}

export function assertMarker(marker, config, { allowUnseeded = false } = {}) {
  if (!marker || typeof marker !== 'object' || marker.format !== SAMPLE_FORMAT || marker.scope !== SAMPLE_SCOPE || marker.databaseName !== SAMPLE_DATABASE || marker.environmentId !== config.environmentId) throw new Error('Synthetic database ownership marker is missing or mismatched.');
  if (marker.seedStatus !== 'ready' && !(allowUnseeded && marker.seedStatus === 'unseeded')) throw new Error('Synthetic dataset is incomplete; automatic reset or reseeding is forbidden.');
  return marker;
}

export function assertEmptySeedTarget(counts) {
  if (!counts || typeof counts !== 'object' || !Object.keys(counts).length || Object.values(counts).some(count => !Number.isInteger(count) || count !== 0)) throw new Error('Seeding requires a verified empty business dataset. Existing data will not be overwritten.');
}

export function verifyDigest(actual, expected) {
  if (typeof actual !== 'string' || typeof expected !== 'string' || !digest.test(actual) || !digest.test(expected) || actual.toLowerCase() !== expected.toLowerCase()) throw new Error('SHA256 integrity verification failed.');
}

export function assertServiceIdentity(actual, expected) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) throw new Error('Service identity is missing or malformed.');
  for (const [key, value] of Object.entries(expected)) if (actual[key] !== value) throw new Error(`Synthetic service identity mismatch: ${key}`);
}

export function generatedSampleConfigCanRestore(name, original, current, buildRunId) {
  if (!uuid.test(buildRunId) || original === current) return false;
  const distDir = `.next-synthetic/${buildRunId}`;
  if (name === 'next-env.d.ts') {
    let normalized = current.replaceAll('\r\n', '\n'), changed = false;
    for (const types of ['routes', 'root-params']) {
      const generated = `import "./${distDir}/types/${types}.d.ts";`;
      if (normalized.split('\n').includes(generated)) { normalized = normalized.replace(generated, `import "./.next/types/${types}.d.ts";`); changed = true; }
    }
    return changed && normalized === original.replaceAll('\r\n', '\n');
  }
  if (name !== 'tsconfig.json') return false;
  try {
    const before = JSON.parse(original), after = JSON.parse(current);
    if (!before || !after || typeof before !== 'object' || typeof after !== 'object' || !Array.isArray(before.include) || !Array.isArray(after.include)) return false;
    const generated = [`${distDir}/types/**/*.ts`, `${distDir}/dev/types/**/*.ts`], include = after.include.filter(value => !generated.includes(value) || before.include.includes(value));
    if (include.length === after.include.length) return false;
    after.include = include; return JSON.stringify(before) === JSON.stringify(after);
  } catch { return false; }
}

export async function shutdownOwnedSupervisor(supervisor, requestStop, waitForExit) {
  if (!supervisor?.pid || supervisor.exitCode !== null) return { cleanupConfirmed: true, preserved: false };
  const stopped = await requestStop().catch(() => null);
  if (stopped?.status !== 'stopped') return { cleanupConfirmed: supervisor.exitCode !== null, preserved: supervisor.exitCode === null };
  // The authenticated supervisor closes its own services and control server, then exits voluntarily.
  if (supervisor.exitCode === null) await waitForExit();
  return { cleanupConfirmed: true, preserved: supervisor.exitCode === null };
}

export function cleanChildEnvironment(base, config, sourceDigest) {
  if (!digest.test(sourceDigest)) throw new Error('A verified source SHA256 is required.');
  const env = {};
  // Preserve only OS/tool discovery values; credentials, proxies and injected loaders cannot leak into children.
  for (const [key, value] of Object.entries(base)) if (/^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|APPDATA|LOCALAPPDATA|USERPROFILE|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(key) && typeof value === 'string') env[key] = value;
  return { ...env, NODE_OPTIONS: '', NODE_ENV: 'development', DATABASE_URL: config.databaseUrl, SETUP_TOKEN_FILE: config.setupTokenFile, HOST: '127.0.0.1', PORT: '4102', PAYMENT_MODE: 'test',
    ALLOWED_ORIGINS: `${config.storeUrl},${config.consoleUrl}`, TRENDYOL_WRITES_ENABLED: 'false', TRENDYOL_ORDER_INGEST_ENABLED: 'false', TRENDYOL_PRODUCTION_WRITES_ENABLED: 'false', TRENDYOL_API_KEY: '', TRENDYOL_API_SECRET: '', TRENDYOL_SELLER_ID: '', TRENDYOL_PROVIDER_CONFIRMED: '', TRENDYOL_ENVIRONMENT: 'stage',
    ZENTRA_SAMPLE_CONFIG: path.join(config.sampleRoot, 'config.json'), ZENTRA_SAMPLE_ENVIRONMENT_ID: config.environmentId, ZENTRA_SAMPLE_BUILD_RUN_ID: config.buildRunId, ZENTRA_SAMPLE_SOURCE_DIGEST: sourceDigest, ZENTRA_SAMPLE_BUILD_ID: config.buildRunId, ZENTRA_NO_LISTEN: 'false',
    VITE_API_URL: config.apiUrl, NEXT_PUBLIC_API_URL: config.apiUrl, NEXT_PUBLIC_ZENTRA_SAMPLE_ENVIRONMENT_ID: config.environmentId, NEXT_PUBLIC_ZENTRA_SAMPLE_BUILD_RUN_ID: config.buildRunId, NEXT_PUBLIC_ZENTRA_SOURCE_DIGEST: sourceDigest, NEXT_TELEMETRY_DISABLED: '1' };
}

export async function acquirePorts(ports = SAMPLE_PORTS) {
  if (!Array.isArray(ports) || new Set(ports).size !== ports.length || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Port selection is invalid.');
  const servers = [];
  const release = async () => Promise.all(servers.map(server => new Promise(resolve => server.close(() => resolve()))));
  try {
    for (const port of ports) {
      const server = createServer();
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen({ host: '127.0.0.1', port, exclusive: true }, () => { server.off('error', reject); resolve(); }); });
      servers.push(server);
    }
    return release;
  } catch {
    await release();
    throw new Error('A synthetic preview port is occupied; no existing service was stopped.');
  }
}
