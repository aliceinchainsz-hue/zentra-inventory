import type { Tx } from './db.js';

/** Exact retained barcodes share one lock namespace with durable order intake. */
export async function lockCatalogBarcodes(c: Tx, barcodes: readonly string[]): Promise<void> {
  // Code-unit ordering is stable and avoids reverse acquisition for two targets.
  for (const barcode of [...new Set(barcodes)].sort()) {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`catalog-barcode:${barcode}`]);
  }
}
