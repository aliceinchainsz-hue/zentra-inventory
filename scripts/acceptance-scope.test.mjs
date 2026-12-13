import test from 'node:test';
import assert from 'node:assert/strict';
import { browserIgnorePatternsForScope } from './acceptance-scope.mjs';

test('inventory includes every current or newly added retail spec while deferring only the three named showroom render suites', () => {
  assert.deepEqual(browserIgnorePatternsForScope('inventory').sort(), ['**/photo-mesh.spec.ts', '**/scene-readiness.spec.ts', '**/shop.spec.ts']);
  assert.deepEqual(browserIgnorePatternsForScope('full'), []);
});
test('unknown scope cannot silently omit tests', () => {
  assert.throws(() => browserIgnorePatternsForScope('inventroy'), /Unknown acceptance scope/);
});
