import {test,expect,type Page,type Route} from '@playwright/test';
import {comparisonFields,type ChannelComparisonData} from '../../lib/channel-comparison';
import {unavailableLocalBackups} from './fixtures/local-backup-status';
const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api',origin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0'),companyId=id(80),actorId=id(99),variantId=id(11);
function comparison():ChannelComparisonData{
 const readAt=new Date().toISOString(),observedAt=new Date(Date.parse(readAt)-1000).toISOString();
 const targets:Record<string,number|string|string[]>={websiteSalePrice:10000,websiteListPrice:12000,trendyolSalePrice:15000,trendyolListPrice:17000,trendyolQuantity:5,websiteTitle:'Web synthetic',websiteDescription:'Synthetic description',websiteImages:['/images/synthetic.png'],trendyolTitle:'Market synthetic',trendyolDescription:'Synthetic description',trendyolImages:['/images/synthetic.png']};
 return {format:'zn-channel-comparison-v1',companyId,actorId,variantId,productId:id(1),sku:'MODEL-1-M',barcode:'BAR-1',readAt,freshnessSeconds:60,inventory:{balance:20,reserved:4,safety:1,allocatedCapacity:8,awaitingOrders:3,suspended:false,websiteAvailable:7,trendyolTarget:5,allocationShortfall:false},pending:{count:0,kinds:[]},attribution:'not-established',providerContacted:false,inventoryChanged:false,fields:comparisonFields.map(([key,channel,label,unit,resolution])=>{
  const observed=key==='trendyolSalePrice'||key==='trendyolQuantity'?targets[key]:null;
  return {key,channel,label,unit,resolution,owner:'Inventory',target:targets[key],observed,state:observed===null?'unknown':'match',reason:channel==='website'?'local_source_no_independent_observation':observed===null?'not_observed':'fresh_observation_matches',observedAt:observed===null?null:observedAt,freshness:observed===null?'missing':'fresh',ageSeconds:observed===null?null:1,pendingKinds:[],pendingTarget:null};
 })};
}
async function fixture(page:Page,{readonly=false}:{readonly?:boolean}={}){
 const actor={id:actorId,name:'Synthetic comparison owner',email:'comparison@example.invalid',role:readonly?'operator':'admin',capabilities:readonly?[]:['catalog.edit','price.edit','stock.adjust','channel.publish']};
 const product={id:id(1),name:'Synthetic model',description:'Synthetic description',brand:'ZN',category:'Elbise',modelCode:'MODEL-1',images:['/images/synthetic.png'],status:'draft',inventoryArchived:false,websitePublished:false,trendyolDesired:false,version:1,variants:[{id:variantId,sku:'MODEL-1-M',barcode:'BAR-1',options:{color:'Ekru',size:'M'},priceCents:10000,listPriceCents:12000,trendyolPriceCents:15000,trendyolListPriceCents:17000,vatRate:10,origin:'TR',version:1,balance:20,reserved:4,safety:1,allocated:8,available:7}]};
 const requests:string[]=[],writes:string[]=[],external:string[]=[],errors:string[]=[],held:Route[]=[];let response=comparison(),status=200,holding=false;
 const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type, X-CSRF-Token, Idempotency-Key','access-control-allow-methods':'GET,OPTIONS'};
 const reply=(route:Route,value:unknown,code=200)=>route.fulfill({status:code,json:value,headers});
 const list=(items:unknown[])=>({items,total:items.length,pageCursor:'comparison.synthetic.page',nextCursor:null,asOf:'2026-10-25T00:00:00.000001Z'});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url()),base=new URL(apiBase);
  if(await unavailableLocalBackups(route,apiBase,origin))return;
  if(url.origin===base.origin&&url.pathname==='/images/synthetic.png')return route.fulfill({status:200,contentType:'image/png',body:Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6QmAAAAAASUVORK5CYII=','base64'),headers});
  if(url.origin!==base.origin||!url.pathname.startsWith(base.pathname+'/')){if(url.origin===origin&&['GET','HEAD'].includes(request.method()))return route.continue();external.push(request.url());return route.abort('blockedbyclient');}
  if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});const path=url.pathname.slice(base.pathname.length);requests.push(request.method()+' '+path);
  if(request.method()!=='GET'){writes.push(request.method()+' '+path);return reply(route,{message:'Unexpected synthetic write'},400);}
  if(path===`/variants/${variantId}/channel-comparison`){if(holding){held.push(route);return;}return reply(route,response,status);}
  const values:Record<string,unknown>={
   '/auth/me':{user:actor,csrfToken:'synthetic-comparison-csrf'},'/auth/status':{setupRequired:false},'/company/profile':{productName:'Zentra Inventory',company:{id:companyId,slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}},
   '/dashboard':{products:1,variants:1,stockUnits:20,availableUnits:7,openIssues:0,pendingJobs:0},'/products':list([product]),[`/products/${product.id}`]:product,
   '/sync/jobs':{items:[]},'/users':{items:[]},'/inventory/movements':list([]),'/inventory/issues':list([]),'/audit':list([]),'/settings/status':{environment:'synthetic',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}},
  };
  if(Object.hasOwn(values,path))return reply(route,values[path]);return reply(route,{message:'Unexpected synthetic read '+path},404);
 });
 await page.goto('/');await expect(page.locator('.stats-grid')).toBeVisible();await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ürünler',exact:true}).click();await page.getByRole('button',{name:'Synthetic model',exact:true}).click();
 const open=async()=>{await page.getByRole('button',{name:'Kanal alanlarını karşılaştır',exact:true}).click();return page.getByRole('region',{name:'Kanal alan karşılaştırması',exact:true});};
 return {open,requests,writes,external,errors,held,reply,setResponse:(value:ChannelComparisonData)=>{response=value;},setStatus:(value:number)=>{status=value;},hold:()=>{holding=true;},unhold:()=>{holding=false;}};
}
test('comparison opens only on explicit variant action and local price/allocation navigation never sends writes',async({page})=>{
 const f=await fixture(page);expect(f.requests.filter(p=>p.endsWith('/channel-comparison'))).toEqual([]);const panel=await f.open();await expect(panel.locator('[data-comparison-field=websiteSalePrice]')).toContainText('100,00');await expect(panel.locator('[data-comparison-field=trendyolSalePrice]')).toContainText('150,00');
 await panel.getByRole('button',{name:'Yerel kanal fiyatlarını aç',exact:true}).click();await expect(panel).toHaveCount(0);const price=page.getByRole('dialog',{name:'Web ve Trendyol fiyatları',exact:true});await expect(price).toBeVisible();await price.getByRole('button',{name:'Kapat',exact:true}).click();
 const next=await f.open();await next.getByRole('button',{name:'Yerel stok tahsisini aç',exact:true}).click();await expect(next).toHaveCount(0);await expect(page.getByRole('dialog')).toBeVisible();expect(f.writes).toEqual([]);expect(f.external).toEqual([]);expect(f.errors).toEqual([]);
});
test('own pending reduction retains held capacity and observed zero without calling it a manual conflict',async({page})=>{
 const f=await fixture(page),v=comparison();v.pending={count:1,kinds:['allocation_reduce']};Object.assign(v.fields.find(p=>p.key==='trendyolQuantity')!,{observed:0,state:'pending',reason:'own_operation_pending',pendingKinds:['allocation_reduce'],pendingTarget:1});f.setResponse(v);const panel=await f.open();const q=panel.locator('[data-comparison-field=trendyolQuantity]');await expect(q).toContainText('Kendi işlemi bekliyor');await expect(q).toContainText('Bekleyen azaltma sonrası hedef: 1');await expect(panel.locator('.channel-comparison-stock div').filter({hasText:'Trendyol’a tutulan kapasite'})).toContainText('8');expect(f.writes).toEqual([]);expect(f.external).toEqual([]);
});
test('refresh reads only the local snapshot and old observations remain unknown rather than current conflict',async({page})=>{
 const f=await fixture(page),v=comparison(),readAt=Date.parse(v.readAt);Object.assign(v.fields.find(p=>p.key==='trendyolQuantity')!,{observed:0,observedAt:new Date(readAt-120000).toISOString(),ageSeconds:120,freshness:'stale',state:'unknown',reason:'observation_stale'});f.setResponse(v);const panel=await f.open();const q=panel.locator('[data-comparison-field=trendyolQuantity]');await expect(q).toContainText('Doğrulanmadı');await expect(q).toContainText('Eski gözlem');const before=f.requests.filter(p=>p.endsWith('/channel-comparison')).length;await panel.getByRole('button',{name:'Yerel karşılaştırmayı yeniden oku',exact:true}).click();await expect.poll(()=>f.requests.filter(p=>p.endsWith('/channel-comparison')).length).toBe(before+1);await expect(q).toContainText('Doğrulanmadı');expect(f.writes).toEqual([]);expect(f.external).toEqual([]);
});
test('a forged company/actor receipt never exposes comparison targets and a fresh retry can recover',async({page})=>{
 const f=await fixture(page),v=comparison();v.actorId=id(999);f.setResponse(v);const panel=await f.open();await expect(panel.getByRole('alert')).toContainText('doğrulanamadı');await expect(panel.locator('table')).toHaveCount(0);f.setResponse(comparison());await panel.getByRole('button',{name:'Yerel karşılaştırmayı yeniden oku',exact:true}).click();await expect(panel.locator('table')).toBeVisible();expect(f.writes).toEqual([]);
});
test('a closed request cannot log out or overwrite a new comparison when its old unauthorized response arrives',async({page})=>{
 const f=await fixture(page);f.hold();const panel=await f.open();await expect.poll(()=>f.held.length).toBeGreaterThan(0);await expect(panel.getByRole('button',{name:'Yerel karşılaştırmayı yeniden oku',exact:true})).toBeDisabled();await page.getByRole('dialog',{name:'Kanal alanlarını karşılaştır',exact:true}).getByRole('button',{name:'Pencereyi kapat',exact:true}).click();f.unhold();const next=await f.open();await expect(next.locator('table')).toBeVisible();for(const old of f.held)await f.reply(old,{message:'Old synthetic unauthorized'},401).catch(()=>{});await expect(next.locator('table')).toBeVisible();await expect(page.locator('.catalog-photo-grid')).toBeVisible();expect(f.writes).toEqual([]);expect(f.errors).toEqual([]);
});
test('read-only staff can compare without receiving local mutation editor buttons',async({page})=>{
 const f=await fixture(page,{readonly:true}),panel=await f.open();await expect(panel.locator('table')).toBeVisible();await expect(panel.getByRole('button',{name:'Yerel kanal fiyatlarını aç',exact:true})).toHaveCount(0);await expect(panel.getByRole('button',{name:'Yerel stok tahsisini aç',exact:true})).toHaveCount(0);expect(f.writes).toEqual([]);expect(f.external).toEqual([]);
});
