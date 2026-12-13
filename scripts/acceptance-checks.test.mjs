import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBrowserEvidence, generatedConfigCanRestore } from './acceptance-checks.mjs';

function goodReport() {
  const execution = () => ({ expectedStatus: 'passed', status: 'expected', results: [{ status: 'passed', errors: [] }] });
  return {
    stats: { expected: 3, skipped: 0, unexpected: 0, flaky: 0 }, errors: [],
    suites: [{ specs: [{ ok: true, tests: [execution(), execution()] }], suites: [{ specs: [{ ok: true, tests: [execution()] }] }] }],
  };
}

test('browser gate accepts real nested passing executions and rejects process or global failures', () => {
  assert.doesNotThrow(() => assertBrowserEvidence(0, goodReport()));
  for (const code of [1, null, undefined, '0']) assert.throws(() => assertBrowserEvidence(code, goodReport()));
  for (const errors of [undefined, null, {}, 'none', [{ message: 'setup failed' }]]) {
    assert.throws(() => assertBrowserEvidence(0, { ...goodReport(), errors }));
  }
});

test('browser report counters must all be present nonnegative integers', () => {
  for (const report of [undefined, null, [], {}, { stats: null }, { stats: [] }]) assert.throws(() => assertBrowserEvidence(0, report));
  for (const counter of ['expected', 'skipped', 'unexpected', 'flaky']) {
    for (const value of [undefined, null, '3', -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const report = goodReport(); report.stats[counter] = value;
      assert.throws(() => assertBrowserEvidence(0, report), counter);
    }
  }
  for (const [counter, value] of [['expected', 0], ['skipped', 1], ['unexpected', 1], ['flaky', 1]]) {
    const report = goodReport(); report.stats[counter] = value;
    assert.throws(() => assertBrowserEvidence(0, report));
  }
});

test('browser summary must match actual complete passing executions', () => {
  const malformed = [
    report => { report.stats.expected = 4; },
    report => { report.stats.expected = 2; },
    report => { delete report.suites; },
    report => { report.suites = []; },
    report => { report.suites[0].suites = {}; },
    report => { delete report.suites[0].specs; },
    report => { report.suites[0].specs[0].ok = false; },
    report => { report.suites[0].specs[0].tests = []; },
    report => { report.suites[0].specs[0].tests[0].results = []; },
    report => { report.suites[0].specs[0].tests[0].results.push({ status: 'passed', errors: [] }); },
    report => { report.suites[0].specs[0].tests[0].expectedStatus = 'failed'; },
    report => { report.suites[0].specs[0].tests[0].status = 'flaky'; },
    report => { report.suites[0].specs[0].tests[0].results[0].status = 'skipped'; },
    report => { delete report.suites[0].specs[0].tests[0].results[0].errors; },
    report => { report.suites[0].specs[0].tests[0].results[0].errors.push({ message: 'failure' }); },
    report => { report.suites[0].specs[0].tests[0].results[0].error = { message: 'failure' }; },
  ];
  for (const change of malformed) {
    const report = goodReport(); change(report);
    assert.throws(() => assertBrowserEvidence(0, report));
  }
});

test('only this run Next generated include paths can be restored', () => {
  const original = JSON.stringify({ compilerOptions: { strict: true }, include: ['next-env.d.ts', '.next/types/**/*.ts'] });
  for (const distDir of ['.next-acceptance', '.next-acceptance/run-2026-10-01']) {
    const generated = JSON.stringify({ compilerOptions: { strict: true }, include: ['next-env.d.ts', '.next/types/**/*.ts', `${distDir}/types/**/*.ts`, `${distDir}/dev/types/**/*.ts`] });
    assert.equal(generatedConfigCanRestore('tsconfig.json', original, generated, distDir), true);
    assert.equal(generatedConfigCanRestore('tsconfig.json', original, generated.replace('true', 'false'), distDir), false);
    assert.equal(generatedConfigCanRestore('tsconfig.json', original, generated, '.next-acceptance/other-run'), false);
  }
  assert.equal(generatedConfigCanRestore('tsconfig.json', original, original), false);
  const defaultGenerated = JSON.stringify({ compilerOptions: { strict: true }, include: ['next-env.d.ts', '.next/types/**/*.ts', '.next-acceptance/types/**/*.ts'] });
  assert.equal(generatedConfigCanRestore('tsconfig.json', original, defaultGenerated), true);
  assert.equal(generatedConfigCanRestore('tsconfig.json', original, JSON.stringify(JSON.parse(original), null, 2)), false);
  assert.equal(generatedConfigCanRestore('other.json', original, original.replace('next-env.d.ts', '.next-acceptance/types/**/*.ts')), false);
});

test('Next generated imports restore only known exact type imports while preserving user edits', () => {
  const original = 'import "./.next/types/routes.d.ts";\nimport "./.next/types/root-params.d.ts";\n';
  for (const distDir of ['.next-acceptance', '.next-acceptance/run-one']) {
    const generated = original.replaceAll('./.next/', `./${distDir}/`);
    assert.equal(generatedConfigCanRestore('next-env.d.ts', original, generated, distDir), true);
    assert.equal(generatedConfigCanRestore('next-env.d.ts', original, generated.replaceAll('\n', '\r\n'), distDir), true);
    assert.equal(generatedConfigCanRestore('next-env.d.ts', original, `// user edit\n${generated}`, distDir), false);
    assert.equal(generatedConfigCanRestore('next-env.d.ts', original, generated, '.next-acceptance/other-run'), false);
  }
  assert.equal(generatedConfigCanRestore('next-env.d.ts', 'const path = "./.next/notes";', 'const path = "./.next-acceptance/notes";'), false);
  assert.equal(generatedConfigCanRestore('next-env.d.ts', original, original.replaceAll('./.next/', './.next-acceptance/')), true);
  assert.equal(generatedConfigCanRestore('next-env.d.ts', original, original.replaceAll('.next/', '.next-acceptance/../')), false);
});
