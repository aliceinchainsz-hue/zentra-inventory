// Captures the README screenshots from a built console with synthetic data only.
// Every /api request is answered in the browser; nothing reaches a real API, Trendyol or the network.
// Usage: build the console (npm run build --workspace @zentra/console), start it
// (npx next start -p 53300 in apps/console), then: node scripts/capture-readme-screenshots.mjs http://127.0.0.1:53300
import { chromium } from '@playwright/test';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const origin = process.argv[2] ?? 'http://127.0.0.1:53300';
const out = resolve(process.argv[3] ?? fileURLToPath(new URL('../docs/assets/', import.meta.url)));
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

const mode=process.argv[4] ?? 'standard';
if (!['standard','motion'].includes(mode)) throw Error('unknown screenshot mode');
const address = new URL(origin);
if (address.protocol !== 'http:' || address.hostname !== '127.0.0.1') throw Error('Only an isolated loopback test console is allowed');
const browser = await chromium.launch({ channel: process.env.ZENTRA_SCREENSHOT_BROWSER || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (!url.pathname.startsWith('/api/')) return route.continue();
    const body = answers[url.pathname.slice(4)];
    return body ? route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(body) }) : route.fulfill({ status: 404, contentType: 'application/json', body: '{"message":"Not Found"}' });
  });
  await page.goto(origin + '/');
  const nav=page.getByRole('navigation', { name: 'Ana menü' });
  await nav.waitFor();
  await page.screenshot({path:resolve(out,'console-overview.png'), animations:'disabled'});
  if(mode==='motion'){
    const lens = page.locator('.hub-nav-lens');
    await page.waitForFunction(() => document.querySelector('.hub-nav-lens')?.getAttribute('data-motion')==='true');
    const a = await lens.boundingBox();
    // Pause and sample the actual CSS transition, without simulating the curve.
    await lens.evaluate(node => {
      const sample = (event) => {
        if (!(event instanceof TransitionEvent) || event.propertyName!=='translate') return;
        const anim=node.getAnimations().find(v=>v instanceof CSSTransition && v.transitionProperty==='translate');
        if (!anim) return;
        anim.pause();
        node.__recordedHubTransition=anim;
      };
      node.addEventListener('transitionrun', sample);
    });
    await nav.getByRole('button',{name:'Ürünler',exact:true}).click();
    await page.waitForFunction(()=>Boolean(document.querySelector('.hub-nav-lens')?.__recordedHubTransition));
    const frames=[];
    for (const ms of [0,80,160,245,334]){
      const y=await lens.evaluate(async(node,t)=>{
        node.__recordedHubTransition.currentTime=t;
        await new Promise(requestAnimationFrame);
        return node.getBoundingClientRect().y;
      },ms);
      frames.push({ms,y});
      await page.screenshot({path:resolve(out,'motion-'+String(ms).padStart(3,'0')+'.png'),clip:{x:20,y:205,width:257,height:121}});
    }
    await lens.evaluate(node=>node.__recordedHubTransition.finish());
    const last=await lens.boundingBox();
    if (!frames.every((f,i)=>i===0||f.y>frames[i-1].y)||last.y<a.y+10)throw Error('real lens did not move through sampled frames');
    await writeFile(resolve(out,'motion-receipt.json'),JSON.stringify({durationMs:335,frames,startY:a.y,endY:last.y,width:1440,height:900,dpr:1},null,2));
  }else{
    await nav.getByRole('button', { name: 'Ürünler', exact: true }).click();
  }
  await page.getByRole('button',{name:'Basic T-shirt',exact:true}).waitFor();
  await page.locator('.catalog-photo-grid').evaluate(el=>el.scrollIntoView({block:'start'}));
  await page.screenshot({path:resolve(out,'console-products.png'), animations:'disabled'});
  for (const name of ['console-overview.png','console-products.png']){
    const {size}=await stat(resolve(out,name));
    if(size>1100*1024)throw Error(name+' is larger than 1.1 MB');
    console.log(name,Math.round(size/1024)+' KB');
  }
} finally { await browser.close(); }
