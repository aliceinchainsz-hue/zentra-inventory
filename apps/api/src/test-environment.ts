export function validateLocalDatabaseUrl(raw: unknown, databaseName: string) {
  let url: URL;
  try { if (typeof raw !== 'string') throw new Error(); url = new URL(raw); }
  catch { throw new Error('Yerel test veritabanı adresi geçersiz.'); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.port !== '54329' || url.pathname !== `/${databaseName}` || url.search || url.hash) throw new Error('Test hedefi yerel 54329 portundaki doğrulanmış veritabanıyla eşleşmiyor.');
  return url;
}
export function validateTestEnvironment(value: unknown): asserts value is { databaseName: string; databaseUrl: string; setupTokenFile: string; adminPassword: string } {
  if (!value || typeof value !== 'object' || !('databaseName' in value) || typeof value.databaseName !== 'string' || !/^zentra_test_[0-9]+$/.test(value.databaseName) || !('databaseUrl' in value)) throw new Error('İzole test veritabanı kimliği geçersiz.');
  validateLocalDatabaseUrl(value.databaseUrl, value.databaseName);
  if (!('setupTokenFile' in value) || typeof value.setupTokenFile !== 'string' || !('adminPassword' in value) || typeof value.adminPassword !== 'string' || value.adminPassword.length < 12) throw new Error('İzole test ayarları eksik.');
}
