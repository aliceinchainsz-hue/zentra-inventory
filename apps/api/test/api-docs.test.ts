import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
// @ts-expect-error plain JavaScript build script without type declarations
import { collectRoutes, renderDocs } from '../../../scripts/api-routes.mjs';

// Compare with LF line endings: a Windows checkout may convert the file to CRLF.
const docs = readFileSync(new URL('../../../docs/API.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

test('docs/API.md lists every controller route (regenerate with node scripts/api-routes.mjs --write)', () => {
  const routes = collectRoutes() as { method: string; path: string }[];
  assert.ok(routes.length > 100);
  assert.equal(renderDocs(docs), docs, 'docs/API.md route table is stale');
  for (const route of routes) assert.ok(docs.includes('| ' + route.method + ' | ' + route.path + ' |'), route.method + ' ' + route.path);
  for (const path of ['/api/inventory/operations/reorder', '/api/inventory/operations/valuation']) assert.ok(routes.some(route => route.path === path), path);
});
