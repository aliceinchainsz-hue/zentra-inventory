import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { apiRoot } from '../src/config.js';
test('backup proof source pins match the reviewed files (run scripts/update-backup-pins.mjs after a reviewed change)', () => {
  const result = spawnSync(process.execPath, [resolve(apiRoot, '../../scripts/update-backup-pins.mjs'), '--check'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});
