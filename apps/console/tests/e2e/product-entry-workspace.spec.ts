import {test,expect,type Page} from '@playwright/test';
import AxeBuilder from '@axe-core/playwright';
import {unavailableLocalBackups} from './fixtures/local-backup-status';
import {productWizard,wizardStep} from './fixtures/product-wizard';
const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api',origin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const actor={id:'10000000-0000-4000-8000-000000000098',name:'Synthetic workspace owner',email:'workspace@example.invalid',role:'admin'};
async function fixture(page:Page){
 const writes:Record<string,unknown>[]=[],blocked:string[]=[],errors:string[]=[];
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  if(await unavailableLocalBackups(route,apiBase,new URL(page.url()).origin))return;
  const request=route.request(),url=new URL(request.url()),base=new URL(apiBase);
  if(url.href==='https://synthetic.example.invalid/dress.jpg')return route.fulfill({contentType:'image/svg+xml',body:'<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="1800" viewBox="0 0 1200 1800"><rect width="1200" height="1800" fill="#f1eae0"/><path d="m410 320 190 65 190-65 90 210-140 55 100 190 130 620H230l130-620 100-190-140-55Z" fill="#9a8b74"/><path d="M460 585h280M360 775h480" fill="none" stroke="#c8bba6" stroke-width="13"/><text x="600" y="1630" text-anchor="middle" font-family="sans-serif" font-size="37" fill="#8d8170">SENTETİK ÜRÜN · YAYINLANMAZ</text></svg>'});
  if(url.origin!==base.origin||!url.pathname.startsWith(base.pathname+'/')){if(url.origin===origin&&['GET','HEAD'].includes(request.method()))return route.continue();blocked.push(url.origin);return route.abort();}
  const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type,X-CSRF-Token,Idempotency-Key','access-control-allow-methods':'GET,POST,OPTIONS'};
  if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
  const path=url.pathname.slice(base.pathname.length);
  if(request.method()==='POST'&&path==='/products'){
   const body=request.postDataJSON();writes.push(body);expect(request.headers()['x-csrf-token']).toBe('synthetic-workspace-csrf');
   return route.fulfill({status:201,headers,json:{...body,id:'10000000-0000-4000-8000-000000000001',version:1,status:'draft',websitePublished:false,variants:body.variants.map((v:Record<string,unknown>,i:number)=>({...v,id:`10000000-0000-4000-8000-${String(i+2).padStart(12,'0')}`,version:1,balance:v.initialStock,reserved:0,allocated:0,safety:0,available:v.initialStock}))}});
  }
  expect(request.method()).toBe('GET');
  const list={items:[],total:0,pageCursor:'synthetic.workspace.page',nextCursor:null,asOf:'2026-10-26T00:00:00.000001Z'};
  const values:Record<string,unknown>={'/auth/me':{user:actor,csrfToken:'synthetic-workspace-csrf'},'/auth/status':{setupRequired:false},'/company/profile':{productName:'Zentra Inventory',company:{id:'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}},'/dashboard':{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0},'/sync/jobs':{items:[]},'/settings/status':{environment:'synthetic',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}},'/products':list,'/inventory/movements':list,'/audit':list};
  expect(Object.hasOwn(values,path),'Unexpected workspace API route: '+path).toBe(true);return route.fulfill({status:200,headers,json:values[path]});
 });
 await page.goto('/');await expect(page.locator('.stats-grid')).toBeVisible();await page.getByRole('button',{name:'Yeni ürün',exact:true}).click();
 return {writes,blocked,errors};
}
async function basics(page:Page){const form=productWizard(page);await form.getByLabel('Ürün adı *',{exact:true}).fill('Sentetik keten elbise');await form.getByLabel('Marka *',{exact:true}).fill('Sentetik');await form.getByLabel('Merkezi kategori *',{exact:true}).fill('Kadın / Elbise');await form.getByLabel('Model kodu *',{exact:true}).fill('SYN-WORKSPACE');}
test('photo-first desktop workspace has full-height navigation, cover preview and persistent actions without a spreadsheet',async({page},testInfo)=>{
 await page.setViewportSize({width:1440,height:1000});const f=await fixture(page),form=productWizard(page);
 const bounds=await form.boundingBox();expect(bounds).toMatchObject({x:0,y:0,width:1440,height:1000});
 await expect(form.locator('[data-step="0"] table')).toHaveCount(0);
 const photos=await form.getByRole('region',{name:'Ürün fotoğraf düzenleyicisi'}).boundingBox(),information=await form.getByRole('region',{name:'Temel ürün bilgileri'}).boundingBox();
 expect(photos!.x+photos!.width).toBeLessThan(information!.x);expect(information!.width).toBeGreaterThan(400);
 const upload=await form.locator('.wizard-upload').boundingBox();expect(upload!.height).toBeGreaterThan(250);
 await basics(page);await form.getByLabel('Ek görsel adresleri',{exact:true}).fill('https://synthetic.example.invalid/dress.jpg');await form.getByRole('button',{name:'Adresleri fotoğraf sırasına ekle',exact:true}).click();
 await expect(form.getByAltText('Ürün kapak önizlemesi')).toBeVisible();await expect(form.locator('.wizard-images figure')).toHaveCount(1);
 await form.locator('.wizard-content').evaluate(el=>el.scrollTop=0);await page.screenshot({path:testInfo.outputPath('product-entry-desktop.png')});
 expect((await new AxeBuilder({page}).include('.product-wizard').analyze()).violations).toEqual([]);
 const footer=await form.locator('.wizard-footer').boundingBox();expect(footer!.y+footer!.height).toBeLessThanOrEqual(1000);
 expect(f.writes).toHaveLength(0);expect(f.errors).toEqual([]);expect(f.blocked).toEqual([]);
});
test('mobile price cards remain inside viewport and preserve optional variants, independent prices and one explicit save',async({page},testInfo)=>{
 await page.setViewportSize({width:390,height:844});const f=await fixture(page),form=productWizard(page);await basics(page);expect(await form.boundingBox()).toMatchObject({x:0,y:0,width:390,height:844});
 await form.locator('.wizard-content').evaluate(el=>el.scrollTop=0);await page.screenshot({path:testInfo.outputPath('product-entry-mobile.png')});
 await wizardStep(page,1);await form.getByLabel('SKU *',{exact:true}).fill('SYN-WORKSPACE-ONE');await form.getByLabel('Barkod *',{exact:true}).fill('SYN-WORKSPACE-BAR');
 await expect(form.getByLabel('Renk',{exact:true})).toHaveValue('');await expect(form.getByLabel('Beden',{exact:true})).toHaveValue('');
 await wizardStep(page,2);const prices=form.getByRole('region',{name:'Varyant kanal fiyatları'});await prices.getByLabel('Web satış fiyatı (₺) *',{exact:true}).fill('125,00');await prices.getByLabel('Trendyol satış fiyatı (₺)',{exact:true}).fill('185,00');
 await wizardStep(page,1);await wizardStep(page,2);await expect(prices.getByLabel('Web satış fiyatı (₺) *',{exact:true})).toHaveValue('125,00');await expect(prices.getByLabel('Trendyol satış fiyatı (₺)',{exact:true})).toHaveValue('185,00');
 expect(await form.evaluate(el=>el.scrollWidth<=el.clientWidth+2)).toBe(true);expect(await prices.evaluate(el=>el.scrollWidth<=el.clientWidth+2)).toBe(true);await expect(prices.locator('table')).toHaveCount(0);
 await form.locator('.wizard-content').evaluate(el=>el.scrollTop=0);await page.screenshot({path:testInfo.outputPath('product-entry-mobile-prices.png')});
 expect((await new AxeBuilder({page}).include('.product-wizard').analyze()).violations).toEqual([]);
 const next=await form.locator('[data-create-product=true]').boundingBox();expect(next!.y+next!.height).toBeLessThanOrEqual(844);expect(f.writes).toHaveLength(0);
 await form.locator('[data-create-product=true]').click();await expect(form).toHaveCount(0);expect(f.writes).toHaveLength(1);
 const variants=f.writes[0].variants as Record<string,unknown>[];expect(variants).toHaveLength(1);expect(variants[0].priceCents).toBe(12500);expect(variants[0].trendyolPriceCents).toBe(18500);expect(variants[0].initialStock).toBe(0);expect(f.errors).toEqual([]);expect(f.blocked).toEqual([]);
});
