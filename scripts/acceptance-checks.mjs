const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function assertBrowserEvidence(exitCode, report) {
  const reject = detail => { throw new Error(`Browser evidence rejected: ${detail}.`); };
  if (exitCode !== 0) reject('the process must exit 0');
  if (!isObject(report) || !isObject(report.stats)) reject('report and stats must be objects');
  for (const counter of ['expected', 'skipped', 'unexpected', 'flaky']) {
    if (!Number.isSafeInteger(report.stats[counter]) || report.stats[counter] < 0) reject(`${counter} must be a nonnegative integer`);
  }
  if (report.stats.expected < 1 || report.stats.skipped || report.stats.unexpected || report.stats.flaky) reject('executed passing tests and zero skipped, failed or flaky tests are required');
  if (!Array.isArray(report.errors) || report.errors.length) reject('global errors must be an empty array');
  if (!Array.isArray(report.suites)) reject('suites must be an array');

  let executed = 0;
  function inspectSuite(suite) {
    if (!isObject(suite) || !Array.isArray(suite.specs)) reject('each suite must contain a specs array');
    for (const spec of suite.specs) {
      if (!isObject(spec) || spec.ok !== true || !Array.isArray(spec.tests) || !spec.tests.length) reject('each spec must contain successful tests');
      for (const test of spec.tests) {
        if (!isObject(test) || test.expectedStatus !== 'passed' || test.status !== 'expected' || !Array.isArray(test.results) || test.results.length !== 1) reject('each test must have one expected passing execution');
        const result = test.results[0];
        if (!isObject(result) || result.status !== 'passed' || !Array.isArray(result.errors) || result.errors.length || result.error != null) reject('test results must pass without errors');
        executed++;
      }
    }
    if (suite.suites !== undefined) {
      if (!Array.isArray(suite.suites)) reject('nested suites must be an array');
      for (const child of suite.suites) inspectSuite(child);
    }
  }
  for (const suite of report.suites) inspectSuite(suite);
  if (executed !== report.stats.expected) reject('summary expected count must match actual passing executions');
}

export function generatedConfigCanRestore(name, original, current, distDir = '.next-acceptance') {
  if (original === current || !/^\.next-acceptance(?:\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(distDir)) return false;
  if (name === 'next-env.d.ts') {
    let normalized = current.replaceAll('\r\n', '\n');
    let generatedChange = false;
    for (const types of ['routes', 'root-params']) {
      const generated = `import "./${distDir}/types/${types}.d.ts";`;
      if (normalized.split('\n').includes(generated)) {
        normalized = normalized.replace(generated, `import "./.next/types/${types}.d.ts";`);
        generatedChange = true;
      }
    }
    return generatedChange && normalized === original.replaceAll('\r\n', '\n');
  }
  if (name !== 'tsconfig.json') return false;
  try {
    const before = JSON.parse(original), after = JSON.parse(current);
    if (!isObject(before) || !isObject(after) || !Array.isArray(before.include) || !Array.isArray(after.include)) return false;
    const generated = [`${distDir}/types/**/*.ts`, `${distDir}/dev/types/**/*.ts`];
    const include = after.include.filter(value => !generated.includes(value) || before.include.includes(value));
    if (include.length === after.include.length) return false;
    after.include = include;
    return JSON.stringify(before) === JSON.stringify(after);
  } catch { return false; }
}
