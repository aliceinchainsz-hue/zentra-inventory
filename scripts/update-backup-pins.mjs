#!/usr/bin/env node
// Refreshes (or with --check verifies) the SHA-256 source pins in
// apps/api/src/backup-proof.ts. The pins bind the backup/restore proof to the
// exact scripts and sources it was reviewed against; run this after an
// intentional, reviewed change to one of the pinned files.
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const target = resolve(root, 'apps/api/src/backup-proof.ts');
const check = process.argv.includes('--check');
let source = await readFile(target, 'utf8');
const block = source.match(/export const BACKUP_INPUT_PINS[^{]*\{([\s\S]*?)\n\}\);/);
if (!block) throw new Error('BACKUP_INPUT_PINS block not found');
const stale = [];
const updated = await Promise.all(block[1].split('\n').map(async line => {
  const m = line.match(/^(\s*)'([^']+)': '([0-9a-f]{64})',?(\r?)$/);
  if (!m) return line;
  const actual = createHash('sha256').update(await readFile(resolve(root, m[2]))).digest('hex');
  if (actual !== m[3]) stale.push(m[2]);
  return m[1] + "'" + m[2] + "': '" + actual + "'," + m[4];
}));
if (check) {
  if (stale.length) { console.error('Stale backup proof pins:\n  ' + stale.join('\n  ') + '\nRun: node scripts/update-backup-pins.mjs'); process.exit(1); }
  console.log('Backup proof pins are current.');
} else {
  source = source.replace(block[1], updated.join('\n'));
  await writeFile(target, source);
  console.log(stale.length ? 'Updated pins: ' + stale.join(', ') : 'Backup proof pins already current.');
}
