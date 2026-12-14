import test from 'node:test';
import assert from 'node:assert/strict';
import { scanText, runScan } from './privacy-scan.mjs';

// Probe strings are assembled at runtime so this file does not match itself.
const j = (...parts) => parts.join('');
const rules = text => scanText(text, 'probe.txt').map(f => f.rule);

test('privacy scan detects each sensitive pattern', () => {
  assert.deepEqual(rules(j('C:', '\\Users\\', 'Jane', 'Roe\\x')), ['windows-user-dir']);
  assert.ok(rules(j('%USERPROFILE%\\', 'Documents\\', 'Codex\\2026-01-01\\task')).includes('codex-workspace-path'));
  assert.deepEqual(rules(j('tel: 0', '532 ', '111 22 33')), ['tr-mobile-phone']);
  assert.deepEqual(rules(j('+90', '5321112233')), ['tr-mobile-phone']);
  assert.deepEqual(rules(j('jane.roe', '@', 'gm', 'ail.com')), ['personal-email']);
  assert.deepEqual(rules(j('const supplier', 'Id = ', '987654;')), ['trendyol-seller-id']);
  assert.deepEqual(rules(j('S-1-5-21-', '2649305000-', '3251415000-', '332338000-1001')), ['windows-machine-sid']);
  assert.deepEqual(rules(j('BRAND', '_ID=', '4321')), ['trendyol-seller-id']);
});

test('privacy scan ignores neutral examples', () => {
  assert.deepEqual(rules(j('C:', '\\Users\\', '<user>', '\\Zentra')), []);
  assert.deepEqual(rules(j('C:', '\\Users\\', 'Example', '\\Zentra')), []);
  assert.deepEqual(rules(j('ops', '@', 'example.com')), []);
  assert.deepEqual(rules('supplierId: 123'), []);
  assert.deepEqual(rules('epoch 1791168950 and 5321112233'), []);
});

test('repository has zero privacy findings', () => {
  assert.deepEqual(runScan(), []);
});

test('own repository references are exempt for any owner; other traces on the same line and other repositories are still reported', () => {
  const o = j('syn', 'thetic', 'ali', 'ce'), d = j('syn', 'thetic-', 'ali', 'ce');
  for (const ok of ['https://github.com/' + o + '/zentra-inventory', 'git+https://github.com/' + d + '/zentra-inventory.git',
    'https://github.com/' + o + '/zentra-inventory/security', 'https://github.com/' + o + '/zentra-inventory/actions/workflows/ci.yml',
    'git@github.com:' + o + '/zentra-inventory.git', o + '@users.noreply.github.com', '42+' + o + '@users.noreply.github.com'])
    assert.deepEqual(rules(ok), [], ok);
  assert.deepEqual(rules('https://github.com/' + o + '/zentra-inventory contact ' + o), ['legacy-trace']);
  assert.deepEqual(rules(o + '@users.noreply.github.com ' + o), ['legacy-trace']);
  assert.deepEqual(rules('https://github.com/' + o + '/zentra-finance'), ['legacy-trace']);
  assert.deepEqual(rules('https://github.com/' + o + '/zentra-inventoryx'), ['legacy-trace']);
});
test('privacy scan flags legacy prefixed identifiers and the bare legacy token, but not ordinary words or integrity hashes', () => {
  const p = j('n', 'h'), P = p.toUpperCase(), C = p[0].toUpperCase() + p[1];
  for (const bad of ['const ' + p + 'Record = 1;', '$' + p + 'StateFile', 'Quote-' + P + 'Argument', 'Invoke-' + C + 'Inspection',
    'legacy' + C + 'Images', p + '_root', p + '-root', 'see ' + p + ' here', '(' + P + ')', p[0] + p[1].toUpperCase() + ' x'])
    assert.deepEqual(rules(bad), ['legacy-prefixed-identifier'], bad);
  for (const ok of ['inherited value', 'enhancement', 'onHover', 'button, input', 'withinHorizon', p + 'x lower continuation'])
    assert.deepEqual(rules(ok), [], ok);
  const hash = '"integrity": "sha512-iyRrM1Pzy9GFMDLsXn1iHUm18' + p + 'KnNMWscjmp4+hpafcZjrr2WbT==",';
  assert.deepEqual(rules(hash), []);
  assert.deepEqual(rules(hash + ' $' + p + 'Record'), ['legacy-prefixed-identifier']);
});
