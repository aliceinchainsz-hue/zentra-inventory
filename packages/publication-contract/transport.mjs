import { binding, canonicalBytes, exact, fail, HEX, isoDate, LIMITS, mediaPath, parseManifest, publicOrigin, ReplicaError, sha256, signedHeaders, validateImage, validateManifest } from './contract.mjs';

/** Deployment-neutral port. Importing it never reads a key, opens a socket,
 * creates credentials, retries or changes the original catalog capture time. */
export function createReplicaTransport({ endpoint, scope, signer, fetchImpl = globalThis.fetch, clock = Date.now, allowLoopbackTest = false, beforeRequest }) {
  binding(scope); scope = Object.freeze({ ...scope });
  let origin;
  try { origin = publicOrigin(endpoint); } catch (failure) {
    const url = new URL(endpoint);
    if (!allowLoopbackTest || url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.pathname !== '/' || url.search || url.hash || url.username || url.password) throw failure;
    origin = url.origin;
  }
  if (typeof signer !== 'function' || typeof fetchImpl !== 'function' || typeof clock !== 'function' || beforeRequest !== undefined && typeof beforeRequest !== 'function') fail('TRANSPORT_CONFIGURATION_INVALID');
  async function request(method, path, body, contentType) {
    const headers = await signedHeaders({ method, path, body, scope, signer, now: clock() });
    if (contentType) headers['Content-Type'] = contentType;
    // Re-read the caller's current recovery/profile authority after any awaited
    // signer and immediately before each I/O, including status and every media.
    await beforeRequest?.(Object.freeze({ method, path }));
    const response = await fetchImpl(origin + path, { method, headers, redirect: 'manual', signal: AbortSignal.timeout(30000), ...(method === 'GET' ? {} : { body }) });
    let bytes = 0; const chunks = [];
    if (!response.body) fail('REPLICA_ACK_INVALID', 502);
    for await (const chunk of response.body) { bytes += chunk.length; if (bytes > 65536) { await response.body.cancel?.().catch(() => {}); fail('REPLICA_ACK_LIMIT', 502); } chunks.push(chunk); }
    let value; try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { fail('REPLICA_ACK_INVALID', 502); }
    if (!response.ok) {
      const code = exact(value, ['code', 'message']) && typeof value.code === 'string' && /^[A-Z_]{1,64}$/.test(value.code) ? value.code : 'REPLICA_REQUEST_FAILED';
      throw new ReplicaError(code, response.status);
    }
    return value;
  }
  async function uploadMedia(descriptor, bytes) {
    if (!exact(descriptor, ['sha256', 'mime', 'bytes']) || !HEX.test(descriptor.sha256) || !['image/png', 'image/jpeg'].includes(descriptor.mime) || !Number.isSafeInteger(descriptor.bytes) || descriptor.bytes < 1 || descriptor.bytes > LIMITS.mediaBytes || !Buffer.isBuffer(bytes) || bytes.length !== descriptor.bytes || sha256(bytes) !== descriptor.sha256) fail('MEDIA_DESCRIPTOR_INVALID');
    validateImage(bytes, descriptor.mime);
    const value = await request('PUT', '/api/replica/media/' + mediaPath(descriptor).slice('/images/'.length), bytes, descriptor.mime);
    if (!exact(value, ['format', 'sha256', 'mime', 'bytes', 'alreadyStored']) || value.format !== 'zentra-public-media-ack-v1' || value.sha256 !== descriptor.sha256 || value.mime !== descriptor.mime || value.bytes !== bytes.length || typeof value.alreadyStored !== 'boolean') fail('REPLICA_ACK_INVALID', 502);
    return value;
  }
  async function publish(manifest) {
    validateManifest(manifest, scope, clock()); const body = canonicalBytes(manifest), captured = parseManifest(body, scope, clock());
    const value = await request('POST', '/api/replica/catalog', body, 'application/json');
    if (!exact(value, ['format', 'companyId', 'publicationId', 'revision', 'digest', 'generatedAt', 'mediaCount', 'productCount', 'alreadyApplied']) || value.format !== 'zentra-public-replica-ack-v1' || value.companyId !== scope.companyId || value.publicationId !== scope.publicationId || value.revision !== captured.revision || value.digest !== sha256(body) || value.generatedAt !== captured.generatedAt || value.mediaCount !== captured.media.length || value.productCount !== captured.products.length || typeof value.alreadyApplied !== 'boolean') fail('REPLICA_ACK_INVALID', 502);
    return value;
  }
  async function status() {
    const value = await request('GET', '/api/replica/status', Buffer.alloc(0));
    if (!exact(value, ['format', 'companyId', 'publicationId', 'ready', 'revision', 'digest', 'generatedAt']) || value.format !== 'zentra-public-replica-status-v1' || value.companyId !== scope.companyId || value.publicationId !== scope.publicationId || typeof value.ready !== 'boolean' || (value.ready ? !Number.isSafeInteger(value.revision) || value.revision < 1 || !HEX.test(value.digest) || !isoDate(value.generatedAt) : value.revision !== null || value.digest !== null || value.generatedAt !== null)) fail('REPLICA_ACK_INVALID', 502);
    return value;
  }
  async function send(manifest, readMedia) {
    validateManifest(manifest, scope, clock()); const captured = parseManifest(canonicalBytes(manifest), scope, clock()); if (typeof readMedia !== 'function') fail('MEDIA_READER_REQUIRED');
    for (const descriptor of captured.media) await uploadMedia(descriptor, await readMedia({ ...descriptor }));
    return publish(captured);
  }
  return Object.freeze({ uploadMedia, publish, status, send });
}
