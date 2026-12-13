import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test,expect,type Page } from '@playwright/test';
const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api';
const origin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const journal='zentra.console.operations.v1';
type Kind='adjust'|'safety'|'allocate';
const titles={adjust:'Stok düzeltmesi',safety:'Güvenlik payını düzenle',allocate:'Trendyol kapasitesi ayır'};
async function fixture(page:Page,kind:Kind,outcomes:unknown[]){
  const writes:{key:string;body:unknown}[]=[],blocked:string[]=[];
  const variant={id:id(2),sku:'SYN-STOCK',barcode:'000Synthetic',options:{size:'M'},priceCents:10000,listPriceCents:10000,vatRate:10,origin:'TR',balance:20,reserved:0,allocated:8,safety:0,available:12,version:2};
  const product={id:id(1),name:'Synthetic stock product',description:'Synthetic only',brand:'ZN',category:'Elbise',modelCode:'SYN',status:'active',websitePublished:false,images:[],version:3,variants:[variant]};
  const list=(items:unknown[])=>({items,total:items.length,pageCursor:'synthetic-one',nextCursor:null,asOf:'2026-10-07T00:00:00.000000Z'});
  const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type, X-CSRF-Token, Idempotency-Key','access-control-allow-methods':'GET,POST,OPTIONS'};
  await page.route('**/*',async route=>{
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request=route.request(),url=new URL(request.url()),method=request.method();
    if(url.origin===origin&&['GET','HEAD'].includes(method))return route.continue();
    if(url.origin!==new URL(apiBase).origin||!url.pathname.startsWith('/api/')){blocked.push(method+' '+url.pathname);return route.abort();}
    if(method==='OPTIONS')return route.fulfill({status:204,headers});
    const path=url.pathname.slice(4),send=(json:unknown)=>route.fulfill({status:200,json,headers});
    if(method==='POST'&&path===`/inventory/${variant.id}/${kind}`){
      writes.push({key:request.headers()['idempotency-key'],body:request.postDataJSON()});expect(outcomes.length).toBeGreaterThan(0);return send(outcomes.shift());
    }
    if(method!=='GET'){blocked.push(method+' '+path);return route.abort();}
    if(path==='/auth/me')return send({user:{id:id(9),name:'Synthetic staff',email:'staff@synthetic.invalid',role:'admin',active:true},csrfToken:'synthetic-stock-only'});
    if(path==='/auth/status')return send({setupRequired:false});
    if(path==='/company/profile')return send({productName:'Zentra Inventory',company:{id:'11111111-1111-4111-8111-111111111111',slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}});
    if(path==='/dashboard')return send({products:1,variants:1,stockUnits:20,availableUnits:12,openIssues:0,pendingJobs:0});
    if(path==='/settings/status')return send({environment:'local',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}});
    if(path==='/products')return send(list([product]));
    if(path==='/inventory/stock')return send({...list([]),summary:{variants:0,unavailable:0,suspended:0,deficit:0}});
    if(['/inventory/movements','/inventory/issues','/audit','/orders'].includes(path))return send(list([]));
    if(['/sync/jobs','/users'].includes(path))return send({items:[]});
    blocked.push(method+' '+path);return route.abort();
  });
  await page.goto('/');await expect(page.getByRole('heading',{name:'Her şey bir arada.'})).toBeVisible();
  await page.getByRole('navigation',{name:'Ana menü',exact:true}).getByRole('button',{name:'Stok & hareketler',exact:true}).click();
  await page.getByRole('button',{name:kind==='adjust'?'Düzelt':kind==='safety'?'Güvenlik payı':'Tahsis',exact:true}).click();
  return {writes,blocked,dialog:page.getByRole('dialog',{name:titles[kind],exact:true})};
}

for(const kind of ['adjust','safety','allocate']as const)test(`invalid200 ${kind}: preserve draft/key; explicit exact retry can complete`,async({page})=>{
  const bad=kind==='adjust'?{ok:false,balance:18}:kind==='safety'?{ok:true,safety:999}:{ok:true,state:'unknown',allocated:3};
  const valid=kind==='adjust'?{ok:true,balance:-2}:kind==='safety'?{ok:true,safety:3}:{ok:true,state:'reconciliation_required',allocated:8};
  const state=await fixture(page,kind,[bad,valid]);
  await state.dialog.getByRole('textbox',{name:new RegExp('^'+(kind==='adjust'?'Değişim adedi':kind==='safety'?'Güvenlik payı':'Yeni toplam tahsis'))}).fill(kind==='adjust'?'-2':'3');
  await state.dialog.getByLabel('İşlem nedeni *',{exact:true}).fill('Synthetic count correction');
  const raw=await state.dialog.locator('input,textarea').evaluateAll(controls=>controls.map(c=>[c.getAttribute('name'),(c as HTMLInputElement).value]));
  await state.dialog.getByRole('button',{name:'Kaydet',exact:true}).click();await expect(state.dialog.getByRole('alert')).toContainText('yanıtı doğrulanamadı');
  expect(await state.dialog.locator('input,textarea').evaluateAll(controls=>controls.map(c=>[c.getAttribute('name'),(c as HTMLInputElement).value]))).toEqual(raw);
  await expect(state.dialog.getByRole('button',{name:'Kaydet',exact:true})).toBeEnabled();expect(state.writes).toHaveLength(1);
  const pending=await page.evaluate(key=>JSON.parse(sessionStorage.getItem(key)!),journal);expect(Object.keys(pending)).toHaveLength(1);
  expect(Object.values(pending).every(value=>Object.keys(value as object).join(',')==='key')).toBe(true);
  await expect(page.locator('main.main-content > .notice.success')).toHaveCount(0);
  await state.dialog.getByRole('button',{name:'Kaydet',exact:true}).click();await expect(state.dialog).toHaveCount(0);
  expect(state.writes).toHaveLength(2);expect(state.writes[1]).toEqual(state.writes[0]);expect(state.blocked).toEqual([]);
  expect(await page.evaluate(key=>Object.keys(JSON.parse(sessionStorage.getItem(key)!)).length,journal)).toBe(0);
  await expect(page.getByText(kind==='adjust'?'Stok hareketi kaydedildi.':kind==='safety'?'Güvenlik payı güncellendi.':'Azaltma talebi kaydedildi. Kanal uzlaştırması tamamlanana kadar kapasite korunur.',{exact:true})).toBeVisible();
});

for(const [label,quantity,value,notice]of [
  ['increase','10',{ok:true,state:'held_pending_channel',allocated:10},'Trendyol kapasitesi merkezde ayrıldı. Dış mağaza stoğu bu işlemle değiştirilmedi.'],
  ['no-op','8',{ok:true,state:'unchanged'},'Tahsis miktarı zaten bu değerde; değişiklik yapılmadı.'],
]as const)test(`valid allocation ${label} retains the existing truthful notice`,async({page})=>{
  const state=await fixture(page,'allocate',[value]);await state.dialog.getByRole('textbox',{name:/^Yeni toplam tahsis/}).fill(quantity);await state.dialog.getByLabel('İşlem nedeni *',{exact:true}).fill('Synthetic allocation');
  await state.dialog.getByRole('button',{name:'Kaydet',exact:true}).click();await expect(state.dialog).toHaveCount(0);await expect(page.getByText(notice,{exact:true})).toBeVisible();expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);
});
