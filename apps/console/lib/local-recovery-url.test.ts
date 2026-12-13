import test from 'node:test';
import assert from 'node:assert/strict';
import { localRecoveryUrl } from './local-recovery-url.ts';

test('restored HTTP and HTTPS copies preserve the current local transport', () => {
  assert.equal(localRecoveryUrl('http://localhost:53639', 'http://localhost:53642'), 'http://localhost:53639');
  assert.equal(localRecoveryUrl('https://localhost:53641', 'https://127.0.0.1:53642'), 'https://localhost:53641');
});
test('restored links cannot downgrade HTTPS, change host, add credentials or hide another path', () => {
  for (const raw of ['http://localhost:53641', 'https://example.invalid:53641', 'https://localhost.example.invalid:53641', 'https://u:p@localhost:53641', 'https://localhost:53641/x', 'https://localhost:53641/?x=1', 'https://localhost:53641/#x', '//localhost:53641', null]) {
    assert.throws(() => localRecoveryUrl(raw, 'https://localhost:53642'), /doğrulanamadı/);
  }
});
test('recovery requires a real nonprivileged explicit port and a local calling page', () => {
  for (const port of [80, 443, 1023, 65536]) assert.throws(() => localRecoveryUrl(`https://localhost:${port}`, 'https://localhost:53642'));
  assert.throws(() => localRecoveryUrl('https://localhost:53641', 'https://other.invalid'));
  assert.throws(() => localRecoveryUrl('https://localhost:53641', 'http://localhost:53642'));
});
