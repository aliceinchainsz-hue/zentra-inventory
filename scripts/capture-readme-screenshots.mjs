// Captures the README screenshots from a built console with synthetic data only.
// Every /api request is answered in the browser; nothing reaches a real API, Trendyol or the network.
// Usage: build the console (npm run build --workspace @zentra/console), start it
// (npx next start -p 53300 in apps/console), then: node scripts/capture-readme-screenshots.mjs http://127.0.0.1:53300
import { chromium } from '@playwright/test';
import { mkdir, stat } from 'node:fs/promises';

const origin = process.argv[2] ?? 'http://127.0.0.1:53300';
const out = new URL('../docs/assets/', import.meta.url);
const actor = { id: 'fd41e773-5d28-4d2e-974c-4a50e4a8f756', name: 'Demo Admin', email: 'demo@example.invalid', role: 'admin', capabilities: ['catalog.edit', 'price.edit', 'stock.adjust', 'channel.publish'] };
const variant = (id, sku, options, priceCents, balance, reserved) => ({ id, sku, barcode: '', options, priceCents, listPriceCents: null, vatRate: 20, origin: 'local', balance, reserved, safety: 0, allocated: 0, available: balance - reserved, version: 1 });
const product = (id, name, category, variants) => ({ id, name, description: 'Demo product', brand: 'Demo', category, modelCode: id.slice(0, 8).toUpperCase(), status: 'active', websitePublished: true, images: [], variants, version: 1 });
const products = [
  product('0b6f8c1e-0000-4000-8000-000000000001', 'Basic T-shirt', 'Apparel', [variant('1b6f8c1e-0000-4000-8000-000000000001', 'TSHIRT-RED-M', { color: 'Red', size: 'M' }, 34990, 24, 2), variant('1b6f8c1e-0000-4000-8000-000000000002', 'TSHIRT-RED-L', { color: 'Red', size: 'L' }, 34990, 3, 1)]),
  product('0b6f8c1e-0000-4000-8000-000000000002', 'Ceramic mug', 'Home', [variant('1b6f8c1e-0000-4000-8000-000000000003', 'MUG-WHITE', { color: 'White' }, 18990, 40, 0)]),
  product('0b6f8c1e-0000-4000-8000-000000000003', 'Canvas tote bag', 'Accessories', [variant('1b6f8c1e-0000-4000-8000-000000000004', 'TOTE-NATURAL', { color: 'Natural' }, 22990, 0, 0)]),
];
const list = items => ({ items, total: items.length, pageCursor: 'demo.page.one', nextCursor: null, asOf: '2026-12-01T09:00:00.000001Z' });
const answers = {
  '/auth/me': { user: actor, csrfToken: 'demo-csrf' }, '/auth/status': { setupRequired: false },
  '/company/profile': { productName: 'Zentra Inventory', company: { id: 'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd', slug: 'demo-company', displayName: 'Demo Company', accountKind: 'owner-free' } },
  '/dashboard': { products: 3, variants: 4, stockUnits: 67, availableUnits: 64, openIssues: 1, pendingJobs: 0 },
  '/settings/status': { environment: 'demo', payment: { mode: 'test' }, trendyol: { configured: false, writesEnabled: false } },
  '/sync/jobs': { items: [] }, '/backups/status': { available: false }, '/users': { items: [{ ...actor, active: true }] },
  '/products': list(products), '/inventory/movements': list([]), '/audit': list([]),
};
await mkdir(out, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 1 });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const body = answers[url.pathname.slice(4)];
    return body ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }) : route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"Not Found"}' });
  });
  const shots = [['console-overview.png', null], ['console-products.png', 'Ürünler']];
  for (const [name, nav] of shots) {
    await page.goto(origin + '/');
    await page.getByRole('navigation', { name: 'Ana menü' }).waitFor();
    if (nav) await page.getByRole('navigation', { name: 'Ana menü' }).getByRole('button', { name: nav, exact: true }).click();
    await page.setViewportSize({ width: 1280, height: nav ? 1400 : 800 });
    await page.waitForTimeout(800);
    const file = new URL(name, out);
    await page.screenshot({ path: file.pathname, type: 'png' });
    const { size } = await stat(file);
    if (size > 300 * 1024) throw new Error(name + ' is larger than 300 KB');
    console.log(name, Math.round(size / 1024) + ' KB');
  }
} finally { await browser.close(); }
