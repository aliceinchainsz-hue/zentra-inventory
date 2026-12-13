// npm run export:interop -- [--from 2026-01-01] [--to 2026-02-01] [--csv out-dir] [--strict-v1] > bundle.json
// --strict-v1 omits the optional barcode/partyName fields (Finance readers older than 0.14.0-rc.1).
// Produces a zentra-interop v1 bundle (contract owned by Zentra Finance). Warnings go to stderr.
import 'reflect-metadata';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Db } from './db.js';
import { checkConfiguration } from './config.js';
import { exportInterop, interopCsv } from './interop-export.js';
checkConfiguration();
const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const parse = (value: string | undefined) => { if (!value) return null; const d = new Date(value); if (Number.isNaN(d.getTime())) throw new Error('Invalid date: ' + value); return d; };
const db = new Db();
try {
  const { bundle, warnings } = await exportInterop(db, parse(arg('--from')), parse(arg('--to')) ?? new Date(), { strictV1: process.argv.includes('--strict-v1') });
  for (const warning of warnings) console.error('warning: ' + warning);
  const csv = arg('--csv');
  if (csv) { await mkdir(csv, { recursive: true }); for (const [name, body] of Object.entries(interopCsv(bundle))) await writeFile(join(csv, name), body); await writeFile(join(csv, 'bundle.json'), JSON.stringify(bundle, null, 2) + '\n'); console.error('Interop bundle written to ' + csv); }
  else process.stdout.write(JSON.stringify(bundle, null, 2) + '\n');
} finally { await db.onModuleDestroy(); }
