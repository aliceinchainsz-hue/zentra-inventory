import { unavailableLocalBackups } from './fixtures/local-backup-status';
import {test,expect,type Page,type Route} from '@playwright/test';
import {readFile,realpath,lstat} from 'node:fs/promises';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api',origin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const company='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',id=(n:number)=>`80000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const actor={id:id(10),name:'Synthetic draft owner',email:'drafts@example.invalid',role:'admin'};
const draft=(n:number,ready=true)=>({id:id(n),companyId:company,state:'incomplete',version:1,reviewHash:'a'.repeat(64),readyForCatalogue:ready,accepted:null,variantOptionsConflict:false,
  observation:{barcode:'BC-MOCK-'+n,modelCode:'Opaque-MODEL',stockCode:'MiXeD-SKU-'+n,channelQuantity:null,salePriceCents:22000,listPriceCents:25000,customerPriceCents:19900},
  catalogue:{modelCode:'Opaque-MODEL',stockCode:'MiXeD-SKU-'+n,title:'Synthetic draft '+n,description:'Synthetic source',brand:'ZN',category:'Gömlek',color:'Beyaz',size:n===1?'M':'L',origin:'TR',vatRate:10,salePriceCents:22000,listPriceCents:25000,images:[]},
  wholesalePriceCents:ready?18000:null,costCents:ready?12000:null,missing:ready?['warehouseCount','imageReview']:['cost','wholesalePrice'],productCandidate:{id:id(20),version:1,name:'Existing model',status:'draft'}});
async function fixture(page:Page,noopAbort=false){
  if(noopAbort)await page.addInitScript(()=>{const Native=AbortController;window.AbortController=class extends Native{abort(){}};});
  const rows=[draft(1),draft(2)],seen:{path:string;key?:string;body?:Record<string,unknown>}[]=[],held:Route[]=[],errors:string[]=[];
  let mode:'valid'|'foreign-list'|'hold-detail'|'hold-read'|'options-conflict'|'foreign-receipt'|'hold-write'|'unauthorized-write'|'stale-completion'|'stale-foreign-refresh'|'stale-local-refresh'|'generic-stale'|'misstatus-stale'='valid';
  const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type,X-CSRF-Token,Idempotency-Key','access-control-allow-methods':'GET,POST,PATCH,OPTIONS'};
  const reply=(route:Route,body:unknown,status=200)=>route.fulfill({status,json:body,headers});
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request=route.request(),url=new URL(request.url()),base=new URL(apiBase);
    if(url.origin===origin&&!url.pathname.startsWith('/api/'))return route.continue();
    if(url.origin!==base.origin||!url.pathname.startsWith(base.pathname+'/')){errors.push('unexpected external request');return route.abort();}
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const path=url.pathname.slice(base.pathname.length),key=request.headers()['idempotency-key'],body=request.method()==='GET'?undefined:request.postDataJSON();seen.push({path,key,body});
    if(path==='/auth/me')return reply(route,{user:actor,csrfToken:'synthetic-csrf'});
    if(path==='/auth/status')return reply(route,{setupRequired:false});
    if(path==='/auth/logout')return reply(route,{ok:true});
    if(path==='/company/profile')return reply(route,{productName:'Zentra Inventory',company:{id:company,slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}});
    if(path==='/dashboard')return reply(route,{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0});
    if(path==='/settings/status')return reply(route,{environment:'synthetic',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}});
    if(path==='/sync/jobs')return reply(route,{items:[]});
    if(path==='/products'||path==='/inventory/movements')return reply(route,{items:[],total:0,pageCursor:'synthetic.empty.one',nextCursor:null,asOf:'2026-10-08T16:00:00.000001Z'});
    if(path==='/inventory/external-drafts')return reply(route,{companyId:mode==='foreign-list'?id(90):company,readAvailable:true,items:rows});
    if(path==='/inventory/external-drafts/read'){
      if(mode==='hold-read'){held.push(route);return;}
      return reply(route,{companyId:company,requestId:key,status:'applied',items:[],nextPageToken:null},201);
    }
    const match=/^\/inventory\/external-drafts\/([^/]+)(\/accept)?$/.exec(path);
    if(match){const row=rows.find(r=>r.id===match[1]);if(!row){errors.push('unknown draft');return route.abort();}
      if(request.method()==='GET'){if(mode==='stale-foreign-refresh'&&row.version>1)return reply(route,{...row,companyId:id(90)});if(mode==='hold-detail'){held.push(route);return;}return reply(route,row);}
      if(request.method()==='PATCH'){
        if(mode==='hold-write'){held.push(route);return;}
        if(mode==='misstatus-stale')return reply(route,{code:'EXTERNAL_DRAFT_CHANGED',message:'Synthetic non-conflict failure'},503);
        if(mode==='generic-stale')return reply(route,{message:'Synthetic unknown conflict'},409);
        if(['stale-completion','stale-foreign-refresh','stale-local-refresh'].includes(mode)&&row.version===1){
          row.version++;row.reviewHash='c'.repeat(64);row.catalogue.title='Synthetic concurrent title';row.catalogue.color='Lacivert';row.costCents=12500;
          if(mode==='stale-local-refresh')row.state='already-local';
          return reply(route,{code:'EXTERNAL_DRAFT_CHANGED',message:'Taslak değişti; güncel kaydı inceleyin.'},409);
        }
        if(mode==='unauthorized-write')return reply(route,{message:'Synthetic expired admission'},401);
        Object.assign(row.catalogue,body.catalogue);row.wholesalePriceCents=body.wholesalePriceCents;row.costCents=body.costCents;row.version++;row.reviewHash='b'.repeat(64);row.variantOptionsConflict=false;row.readyForCatalogue=true;return reply(route,row);
      }
      if(match[2]&&request.method()==='POST'){
        if(mode==='options-conflict'){row.variantOptionsConflict=true;row.readyForCatalogue=false;return reply(route,{code:'EXTERNAL_VARIANT_OPTIONS_CONFLICT',message:'Bu üründe aynı renk/beden zaten mevcut.'},409);}
        const receipt={ok:true,companyId:mode==='foreign-receipt'?id(90):company,draftId:row.id,productId:id(20),variantId:id(30),reviewHash:body.reviewHash,state:'accepted-local',stockBalanceAtAcceptance:0,warehouseCountPending:true,version:row.version+1};
        if(mode!=='foreign-receipt'){row.state='accepted-local';row.accepted={productId:id(20),variantId:id(30),reviewHash:row.reviewHash,stockBalanceAtAcceptance:0} as unknown as null;row.version++;row.readyForCatalogue=false;}
        return reply(route,receipt,201);
      }
    }
    errors.push('unhandled '+path);return route.abort();
  });
  await page.goto('/');await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();
  const pane=page.getByRole('region',{name:'Dış ürün taslakları'});
  return {pane,rows,seen,held,errors,mode:(next:typeof mode)=>mode=next,release:async(index:number,kind:'detail'|'read'|'401'|'complete')=>{
    const r=held[index],key=r.request().headers()['idempotency-key'];
    if(kind==='complete'){
      const body=r.request().postDataJSON(),row=rows[0];Object.assign(row.catalogue,body.catalogue);row.wholesalePriceCents=body.wholesalePriceCents;row.costCents=body.costCents;row.version++;row.reviewHash='b'.repeat(64);
      return reply(r,row);
    }
    await reply(r,kind==='401'?{message:'old admission'}:kind==='detail'?rows[0]:{companyId:company,requestId:key,status:'applied',items:[],nextPageToken:null},kind==='401'?401:kind==='read'?201:200).catch(()=>{});
  }};
}
async function review(page:Page){await page.getByLabel('Kimlik, renk/beden ve ayrı fiyat alanlarını inceledim.').check();await page.getByLabel('Yeni varyant 0 stokla başlasın; fiziksel depo sayımını ayrıca yapacağım.').check();}
test('foreign draft list cannot offer firm-bound details or acceptance',async({page})=>{
  const f=await fixture(page);f.mode('foreign-list');await f.pane.getByRole('button',{name:'Taslakları yenile'}).click();await expect(f.pane.getByRole('alert')).toContainText('Firma taslak listesi doğrulanamadı');
  expect(f.seen.filter(s=>s.path.endsWith('/accept'))).toHaveLength(0);
});
test('late detail after back cannot replace a newer selected draft when abort is ineffective',async({page})=>{
  const f=await fixture(page,true);f.mode('hold-detail');await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await expect.poll(()=>f.held.length).toBe(1);await f.pane.getByRole('button',{name:'Taslak listesine dön'}).click();
  f.mode('valid');await f.pane.getByRole('button',{name:'Taslağı incele'}).nth(1).click();await expect(page.getByLabel('SKU',{exact:true})).toHaveValue('MiXeD-SKU-2');await f.release(0,'detail');await expect(page.getByLabel('SKU',{exact:true})).toHaveValue('MiXeD-SKU-2');expect(f.errors).toEqual([]);
});
test('cancelled read cannot clear a newer read or apply a late response when abort is ineffective',async({page})=>{
  const f=await fixture(page,true);f.mode('hold-read');await f.pane.getByRole('button',{name:'V2 ürünlerini oku'}).click();await expect.poll(()=>f.held.length).toBe(1);await f.pane.getByRole('button',{name:'Okumayı bırak'}).click();await f.pane.getByRole('button',{name:'V2 ürünlerini oku'}).click();await expect.poll(()=>f.held.length).toBe(2);
  await f.release(0,'read');await expect(f.pane.getByRole('button',{name:'V2 ürünlerini oku'})).toBeDisabled();await expect(f.pane.getByRole('button',{name:'Okumayı bırak'})).toBeVisible();await f.release(1,'read');await expect(f.pane.getByText('Okuma tamamlandı. Aynı ürünler yeniden oluşturulmadı.',{exact:true})).toBeVisible();expect(f.seen.filter(s=>s.path.endsWith('/read'))).toHaveLength(2);
});
test('typed options conflict unlocks a rejected intent for review and saved size correction',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).nth(1).click();await review(page);f.mode('options-conflict');await f.pane.getByRole('button',{name:'Yerel kataloğa kabul et'}).click();
  await expect(f.pane.getByText('Mevcut varyant korunuyor;', {exact:false})).toBeVisible();await expect(page.getByLabel('Beden',{exact:true})).toBeEnabled();await expect(f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'})).toHaveCount(0);
  f.mode('valid');await page.getByLabel('Beden',{exact:true}).fill('XL');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();await expect(page.getByLabel('Beden',{exact:true})).toHaveValue('XL');await review(page);await f.pane.getByRole('button',{name:'Yerel kataloğa kabul et'}).click();await expect(f.pane.getByText('Yerel kabul kaydı:',{exact:false})).toBeVisible();
  const writes=f.seen.filter(s=>s.path.endsWith('/accept'));expect(writes).toHaveLength(2);expect(writes[0].key).not.toBe(writes[1].key);expect(f.errors).toEqual([]);
});
test('malformed acceptance remains locked and retry keeps exact key/body; double click dispatches once',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await review(page);f.mode('foreign-receipt');await f.pane.getByRole('button',{name:'Yerel kataloğa kabul et'}).evaluate((e:HTMLButtonElement)=>{e.click();e.click();});
  await expect(f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'})).toBeVisible();await expect(f.pane.getByRole('button',{name:'Taslak listesine dön'})).toBeDisabled();await expect(page.getByLabel('Beden',{exact:true})).toBeDisabled();expect(f.seen.filter(s=>s.path.endsWith('/accept'))).toHaveLength(1);
  f.mode('valid');await f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'}).click();await expect(f.pane.getByText('Yerel kabul kaydı:',{exact:false})).toBeVisible();const writes=f.seen.filter(s=>s.path.endsWith('/accept'));expect(writes[0].key).toBe(writes[1].key);expect(writes[0].body).toEqual(writes[1].body);
});
test('late old read 401 cannot expire a same-account fresh admission',async({page})=>{
  const f=await fixture(page,true);f.mode('hold-read');await f.pane.getByRole('button',{name:'V2 ürünlerini oku'}).click();await expect.poll(()=>f.held.length).toBe(1);await page.getByRole('button',{name:'Çıkış'}).click();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();f.mode('valid');await page.getByRole('button',{name:'Bağlantı durumunu yeniden kontrol et'}).click();await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();await f.release(0,'401');await expect(f.pane.getByRole('button',{name:'V2 ürünlerini oku'})).toBeEnabled();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toHaveCount(0);
});
test('unsaved external draft: cancelling back preserves values; explicit discard restores saved source',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();
  const cost=page.getByLabel('Maliyet (₺)',{exact:true});await cost.fill('139,50');
  page.once('dialog',dialog=>dialog.dismiss());await f.pane.getByRole('button',{name:'Taslak listesine dön'}).click();
  await expect(cost).toHaveValue('139,50');expect(f.seen.filter(r=>r.body?.catalogue)).toHaveLength(0);
  page.once('dialog',dialog=>dialog.accept());await f.pane.getByRole('button',{name:'Taslak listesine dön'}).click();
  await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await expect(cost).toHaveValue('120,00');expect(f.errors).toEqual([]);
});
test('unsaved external draft: menu, wordmark and logout honour cancelled discard; same view retains form',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();
  const size=page.getByLabel('Beden',{exact:true});await size.fill('XL');
  const nav=page.getByRole('navigation',{name:'Ana menü'});
  await nav.getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();await expect(size).toHaveValue('XL');
  for(const target of [nav.getByRole('button',{name:'Ürünler',exact:true}),page.locator('.sidebar .wordmark'),page.getByRole('button',{name:'Çıkış',exact:true})]){
    page.once('dialog',dialog=>dialog.dismiss());await target.click();await expect(size).toHaveValue('XL');
  }
  expect(f.seen.filter(r=>r.path==='/auth/logout')).toHaveLength(0);
  page.once('dialog',dialog=>dialog.accept());await nav.getByRole('button',{name:'Ürünler',exact:true}).click();await expect(f.pane).toHaveCount(0);
  await nav.getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await expect(size).toHaveValue('M');expect(f.errors).toEqual([]);
});
test('unsaved external draft: reload warning tracks dirty fields and is detached on clean departure',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();
  const warning=()=>page.evaluate(()=>{const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;});
  expect(await warning()).toBe(false);await page.getByLabel('Beden',{exact:true}).fill('XL');expect(await warning()).toBe(true);
  await page.getByLabel('Beden',{exact:true}).fill('M');expect(await warning()).toBe(false);
  await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ürünler',exact:true}).click();expect(await warning()).toBe(false);expect(f.errors).toEqual([]);
});
test('pending external completion: navigation and logout retain the owned write until valid receipt',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();
  await page.getByLabel('Maliyet (₺)',{exact:true}).fill('139,50');f.mode('hold-write');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();await expect.poll(()=>f.held.length).toBe(1);
  const nav=page.getByRole('navigation',{name:'Ana menü'});
  for(const target of [nav.getByRole('button',{name:'Ürünler',exact:true}),page.locator('.sidebar .wordmark'),page.getByRole('button',{name:'Çıkış',exact:true})]){
    await target.click();await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toHaveValue('139,50');await expect(f.pane.getByRole('alert')).toContainText('sonucu doğrulanmadan');
  }
  expect(f.seen.filter(r=>r.path==='/auth/logout')).toHaveLength(0);expect(f.seen.filter(r=>r.body?.catalogue)).toHaveLength(1);
  expect(await page.evaluate(()=>{const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;})).toBe(true);
  f.mode('valid');await f.release(0,'complete');await expect(f.pane.getByText('Eksik alanlar kaydedildi.',{exact:false})).toBeVisible();
  await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toBeEnabled();await nav.getByRole('button',{name:'Ürünler',exact:true}).click();await expect(f.pane).toHaveCount(0);expect(f.errors).toEqual([]);
});
test('uncertain external acceptance: leave attempts preserve exact retry identity and body',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await review(page);f.mode('foreign-receipt');await f.pane.getByRole('button',{name:'Yerel kataloğa kabul et'}).click();
  await expect(f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'})).toBeVisible();
  await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Stok & hareketler',exact:true}).click();await page.getByRole('button',{name:'Çıkış',exact:true}).click();
  await expect(f.pane.getByRole('alert')).toContainText('sonucu doğrulanmadan');expect(f.seen.filter(r=>r.path==='/auth/logout')).toHaveLength(0);
  f.mode('valid');await f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'}).click();await expect(f.pane.getByText('Yerel kabul kaydı:',{exact:false})).toBeVisible();
  const writes=f.seen.filter(r=>r.path.endsWith('/accept'));expect(writes).toHaveLength(2);expect(writes[0].key).toBe(writes[1].key);expect(writes[0].body).toEqual(writes[1].body);expect(f.errors).toEqual([]);
});
test('external completion 401: security expiry bypasses dirty-leave guard',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await page.getByLabel('Beden',{exact:true}).fill('XL');
  f.mode('unauthorized-write');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();
  expect(await page.evaluate(()=>{const event=new Event('beforeunload',{cancelable:true});window.dispatchEvent(event);return event.defaultPrevented;})).toBe(false);expect(f.errors).toEqual([]);
});
test('stale completion retains edits and fresh untouched fields; explicit review sends fresh version once',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await page.getByLabel('Maliyet (₺)',{exact:true}).fill('139,50');await page.getByLabel('Beden',{exact:true}).fill('XL');f.mode('stale-completion');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();
  const recovery=f.pane.getByRole('region',{name:'Korunan taslak düzenlemeleri'});await expect(recovery).toBeVisible();await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toHaveValue('139,50');await expect(page.getByLabel('Beden',{exact:true})).toHaveValue('XL');await expect(page.getByLabel('Ürün adı',{exact:true})).toHaveValue('Synthetic concurrent title');await expect(page.getByLabel('Renk',{exact:true})).toHaveValue('Lacivert');
  await expect(recovery).toContainText('125,00');await expect(f.pane.getByRole('button',{name:'Eksik alanları kaydet'})).toBeDisabled();expect(f.seen.filter(r=>r.body?.catalogue)).toHaveLength(1);
  page.once('dialog',dialog=>dialog.dismiss());await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ürünler',exact:true}).click();await expect(recovery).toBeVisible();
  await page.getByLabel('Güncel kaynakla korunan düzenlemelerimi karşılaştırdım.').check();f.mode('valid');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();await expect(f.pane.getByText('Eksik alanlar kaydedildi.',{exact:false})).toBeVisible();await expect(recovery).toHaveCount(0);
  const writes=f.seen.filter(r=>r.body?.catalogue);expect(writes).toHaveLength(2);expect(writes[0].body?.version).toBe(1);expect(writes[1].body?.version).toBe(2);expect(writes[0].key).not.toBe(writes[1].key);expect((writes[1].body?.catalogue as Record<string,unknown>).title).toBe('Synthetic concurrent title');expect(f.errors).toEqual([]);
});
test('stale completion foreign refresh keeps inputs locked for write until a trusted manual GET succeeds',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await page.getByLabel('Maliyet (₺)',{exact:true}).fill('139,50');f.mode('stale-foreign-refresh');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();
  const recovery=f.pane.getByRole('region',{name:'Korunan taslak düzenlemeleri'});await expect(recovery.getByRole('button',{name:'Güncel taslağı yeniden oku'})).toBeVisible();await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toHaveValue('139,50');await expect(f.pane.getByRole('button',{name:'Eksik alanları kaydet'})).toBeDisabled();expect(f.seen.filter(r=>r.body?.catalogue)).toHaveLength(1);
  await page.getByLabel('Maliyet (₺)',{exact:true}).fill('141,00');f.mode('valid');await recovery.getByRole('button',{name:'Güncel taslağı yeniden oku'}).click();await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toHaveValue('141,00');await expect(page.getByLabel('Ürün adı',{exact:true})).toHaveValue('Synthetic concurrent title');await expect(page.getByLabel('Güncel kaynakla korunan düzenlemelerimi karşılaştırdım.')).toBeVisible();expect(f.seen.filter(r=>r.body?.catalogue)).toHaveLength(1);expect(f.errors).toEqual([]);
});
test('stale completion now local record retains unapplied input and cannot overwrite the source',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await page.getByLabel('Maliyet (₺)',{exact:true}).fill('139,50');f.mode('stale-local-refresh');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();
  const recovery=f.pane.getByRole('region',{name:'Korunan taslak düzenlemeleri'});await expect(recovery).toContainText('139,50');await expect(recovery.getByRole('alert')).toContainText('forma aktarılmadı');await expect(f.pane.getByRole('button',{name:'Eksik alanları kaydet'})).toHaveCount(0);expect(f.seen.filter(r=>r.body?.catalogue)).toHaveLength(1);
  page.once('dialog',dialog=>dialog.dismiss());await f.pane.getByRole('button',{name:'Taslak listesine dön'}).click();await expect(recovery).toBeVisible();expect(f.errors).toEqual([]);
});
test('generic completion 409 cannot unlock or rotate an uncertain request',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await page.getByLabel('Maliyet (₺)',{exact:true}).fill('139,50');f.mode('generic-stale');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();
  await expect(f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'})).toBeVisible();await expect(f.pane.getByRole('region',{name:'Korunan taslak düzenlemeleri'})).toHaveCount(0);await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toBeDisabled();await f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'}).click();const writes=f.seen.filter(r=>r.body?.catalogue);expect(writes).toHaveLength(2);expect(writes[0].key).toBe(writes[1].key);expect(writes[0].body).toEqual(writes[1].body);expect(f.errors).toEqual([]);
});
test('non-409 stale error label cannot authorize a fresh request',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'Taslağı incele'}).first().click();await page.getByLabel('Maliyet (₺)',{exact:true}).fill('139,50');f.mode('misstatus-stale');await f.pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();
  await expect(f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'})).toBeVisible();await expect(f.pane.getByRole('region',{name:'Korunan taslak düzenlemeleri'})).toHaveCount(0);await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toBeDisabled();await f.pane.getByRole('button',{name:'Aynı işlemi yeniden dene'}).click();const writes=f.seen.filter(r=>r.body?.catalogue);expect(writes).toHaveLength(2);expect(writes[0].key).toBe(writes[1].key);expect(writes[0].body).toEqual(writes[1].body);expect(f.errors).toEqual([]);
});
test('actual isolated PostgreSQL API and fake V2 port: preserve L, reject M collision, complete costs, accept once at zero stock and retain receipt on F5',async({page,context})=>{
  const file=process.env.ZENTRA_V2_REAL_FIXTURE;test.skip(!file,'Requires owned isolated synthetic PostgreSQL/API fixture; never a real provider account.');
  const runId=process.env.ZENTRA_E2E_BUILD_RUN_ID;if(!runId||!/^[a-f0-9-]{36}$/.test(runId))throw new Error('Owned build identity required');
  const expected=resolve(fileURLToPath(new URL('../../../../',import.meta.url)),'.local','acceptance-artifacts',runId,'v2-fixture.json');
  if(!file||resolve(file)!==expected)throw new Error('Unexpected synthetic fixture path');
  expect((await lstat(file)).isSymbolicLink()).toBe(false);expect(await realpath(file)).toBe(file);const f=JSON.parse(await readFile(file,'utf8'));
  expect(f.format).toBe('zn-owned-v2-browser-fixture-v1');expect(f.runId).toBe(runId);expect(f.providerContacted).toBe(false);
  expect(f.apiBase).toBe(apiBase);expect(f.companyId).toBe(company);await context.addCookies([{name:'zn_session',value:f.sessionToken,url:origin,httpOnly:true,sameSite:'Lax'}]);
  const health=await context.request.get(apiBase+'/health');expect((await health.json()).acceptanceRunId).toBe(f.runId);
  await page.goto('/');await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();const pane=page.getByRole('region',{name:'Dış ürün taslakları'});
  expect(f.barcodeL).toBe(f.skuL.slice(0,-2)+'-BC-L');const row=()=>pane.getByRole('row').filter({has:page.getByText(f.barcodeL,{exact:true})});
  await pane.getByRole('button',{name:'V2 ürünlerini oku'}).click();await expect(row()).toHaveCount(1);await row().getByRole('button',{name:'Taslağı incele'}).click();
  await expect(page.getByLabel('Beden',{exact:true})).toHaveValue('L');await expect(page.getByLabel('SKU',{exact:true})).toHaveValue(f.skuL);await expect(page.getByLabel('SKU',{exact:true})).toHaveAttribute('readonly','');await expect(page.getByLabel('Maliyet (₺)',{exact:true})).toHaveValue('');
  await expect(pane.getByText('Kanal miktarı: Bilinmiyor',{exact:false})).toBeVisible();await page.getByLabel('Toptan fiyat (₺)',{exact:true}).fill('180');await page.getByLabel('Maliyet (₺)',{exact:true}).fill('120');await page.getByLabel('Beden',{exact:true}).fill('M');await pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();
  await expect(pane.getByText('Mevcut varyant korunuyor;', {exact:false})).toBeVisible();await expect(pane.getByRole('button',{name:'Yerel kataloğa kabul et'})).toBeDisabled();
  await page.getByLabel('Beden',{exact:true}).fill('L');await pane.getByRole('button',{name:'Eksik alanları kaydet'}).click();await expect(pane.getByText('Eksik alanlar kaydedildi.',{exact:false})).toBeVisible();await review(page);await pane.getByRole('button',{name:'Yerel kataloğa kabul et'}).evaluate((e:HTMLButtonElement)=>{e.click();e.click();});await expect(pane.getByText('Yerel kabul kaydı:',{exact:false})).toBeVisible();
  await page.reload();await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Dış ürün taslakları',exact:true}).click();await expect(row()).toHaveCount(1);await row().getByRole('button',{name:'Taslağı incele'}).click();await expect(pane.getByText('Kabul anındaki yeni varyant stoğu 0',{exact:false})).toBeVisible();await pane.getByRole('button',{name:'Taslak listesine dön'}).click();await pane.getByRole('button',{name:'V2 ürünlerini oku'}).click();await expect(row()).toHaveCount(1);
  const response=await context.request.get(apiBase+'/products/'+f.productId);expect(response.ok()).toBe(true);const product=await response.json();expect(product.id).toBe(f.productId);expect(product.variants.find((variant:{id:string})=>variant.id===f.originalVariant).balance).toBe(17);
});
