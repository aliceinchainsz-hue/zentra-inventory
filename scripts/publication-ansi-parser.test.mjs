import test from 'node:test';
import assert from 'node:assert/strict';

for (const revision of ['r4', 'r5', 'r7']) {
  test(`archived ${revision} ANSI parsing preserves exact all-pass counts and rejects ambiguous or failed totals`, async () => {
    const { nativeTestCount } = await import(`../candidates/publication-r7/organization/publication-v2/publication-guards-v2.spec-${revision}.mjs`);
    const esc = String.fromCharCode(27);
    assert.equal(nativeTestCount(`${esc}[1m Tests${esc}[0m 82 passed (82)\n`, 'vitest'), 82);
    for (const footer of ['Tests 82 passed (83)', 'Tests 82 passed | 1 skipped (83)', 'Tests 0 passed (0)', 'Tests 82 passed (82)\nTests 82 passed (82)']) {
      assert.throws(() => nativeTestCount(`${esc}[0m${footer}`, 'vitest'), /vitest/);
    }
  });
}
