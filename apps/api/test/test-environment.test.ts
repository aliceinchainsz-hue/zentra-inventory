import test from 'node:test';
import assert from 'node:assert/strict';
import { validateTestEnvironment } from '../src/test-environment.js';
const fixture = { databaseName: 'zentra_test_123', databaseUrl: 'postgresql://test:unused@127.0.0.1:54329/zentra_test_123', setupTokenFile: 'test-token', adminPassword: 'unused-test-password' };
test('test target validation accepts the matching isolated loopback database', () => assert.doesNotThrow(() => validateTestEnvironment(fixture)));
test('test target validation rejects mismatched name, ordinary database, host, port and query before connecting', () => {
  for (const url of ['postgresql://test:unused@127.0.0.1:54329/zentra','postgresql://test:unused@127.0.0.1:54329/zentra_test_999','postgresql://test:unused@external.invalid:54329/zentra_test_123','postgresql://test:unused@127.0.0.1:5432/zentra_test_123',fixture.databaseUrl+'?host=external.invalid','invalid']) assert.throws(() => validateTestEnvironment({ ...fixture, databaseUrl: url }));
  assert.throws(() => validateTestEnvironment({ ...fixture, databaseName: 'zentra' }));
});
