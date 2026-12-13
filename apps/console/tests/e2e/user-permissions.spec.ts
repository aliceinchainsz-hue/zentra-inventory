import { test, expect, type Page } from '@playwright/test';
import { syntheticCompanyProfile } from './fixtures/company-profile';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { privateListFixture } from './staff-page-fixture';

const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api';
const consoleOrigin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const actorId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',targetId='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const caps=['catalog.edit','price.edit','stock.adjust','channel.publish'];
type User={id:string;email:string;name:string;role:'admin'|'operator';active:boolean;accessVersion:number;capabilityOverrides:Record<string,boolean>|null;capabilities:string[]};
const effective=(user:User)=>caps.filter(cap=>user.capabilityOverrides?.[cap]??(user.role==='admin'||cap!=='stock.adjust'));

async function fixture(page:Page,mode:'normal'|'ambiguous'|'self'='normal'){
 const actor:User={id:actorId,email:'admin@example.invalid',name:'Synthetic admin',role:'admin',active:true,accessVersion:1,capabilityOverrides:null,capabilities:[...caps]};
 const target:User={id:targetId,email:'staff@example.invalid',name:'Synthetic operator',role:'operator',active:true,accessVersion:1,capabilityOverrides:null,capabilities:['catalog.edit','price.edit','channel.publish']};
 const users=[actor,target],requests:Array<{body:{accessVersion:number;capabilityOverrides:Record<string,boolean>|null};key:string|undefined}>=[],receipts=new Map<string,unknown>();let authenticated=true;
 await page.route(`${apiBase}/**`,async route=>{
  if(await unavailableLocalBackups(route,apiBase,new URL(page.url()).origin))return;
  if(await syntheticCompanyProfile(route,apiBase,new URL(page.url()).origin))return;
  const request=route.request(),path=new URL(request.url()).pathname.replace('/api','');
  const headers={'access-control-allow-origin':consoleOrigin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type, X-CSRF-Token, Idempotency-Key','access-control-allow-methods':'GET,PATCH,OPTIONS'};
  if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
  if(path==='/auth/me'&&!authenticated)return route.fulfill({status:401,json:{message:'Synthetic session revoked'},headers});
  if(request.method()==='PATCH'&&path.endsWith('/permissions')){
   const body=request.postDataJSON(),key=request.headers()['idempotency-key'];requests.push({body,key});
   const user=users.find(row=>path===`/users/${row.id}/permissions`)!;
   if(receipts.has(key))return route.fulfill({status:200,json:receipts.get(key),headers});
   if(body.accessVersion!==user.accessVersion)return route.fulfill({status:409,json:{code:'USER_ACCESS_CHANGED',message:'Kullanıcının erişimi değişti. Güncel izinleri yeniden inceleyin.'},headers});
   user.capabilityOverrides=body.capabilityOverrides;user.accessVersion++;user.capabilities=effective(user);
   const receipt={user:{...user},changed:true,revokedSessions:1};receipts.set(key,receipt);
   if(user.id===actorId)authenticated=false;
   if(mode==='ambiguous'&&requests.length===1)return route.fulfill({status:200,json:{},headers});
   return route.fulfill({status:200,json:receipt,headers});
  }
  const responses:Record<string,unknown>={
   '/auth/me':{user:actor,csrfToken:'synthetic-csrf'},'/auth/status':{setupRequired:false},'/users':{items:users},
   '/products':{items:[]},'/dashboard':{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0},
   '/sync/jobs':{items:[]},'/inventory/movements':{items:[]},'/inventory/issues':{items:[]},'/audit':{items:[]},
   '/settings/status':{environment:'local',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}},
   '/inventory/stock':{items:[],total:0,pageCursor:'stock-empty',nextCursor:null,asOf:'2026-10-25T12:00:00.000000Z',summary:{variants:0,unavailable:0,suspended:0,deficit:0}},
  };
  return route.fulfill({status:200,json:privateListFixture(path,responses[path])??{ok:true},headers});
 });
 await page.goto('/');await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ayarlar',exact:true}).click();
 const selected=mode==='self'?actor:target;
 const open=async()=>{await page.getByRole('button',{name:`${selected.name} işlem izinlerini düzenle`,exact:true}).click();return page.getByRole('form',{name:`${selected.name} işlem izinleri`,exact:true});};
 return {requests,users,target:selected,open};
}

test('four independent permissions preserve defaults and one double-submit produces one versioned request',async({page})=>{
 const state=await fixture(page),form=await state.open();
 await expect(form.getByRole('combobox')).toHaveCount(4);await expect(form.getByRole('combobox',{name:'Stok düzeltme',exact:true})).toHaveValue('default');
 await form.getByRole('combobox',{name:'Fiyat değiştirme',exact:true}).selectOption('deny');
 await form.evaluate(element=>{(element as HTMLFormElement).requestSubmit();(element as HTMLFormElement).requestSubmit();});
 await expect(page.getByText('İşlem izinleri güncellendi. Hedef kullanıcının oturumları kapatıldı.',{exact:true})).toBeVisible();
 expect(state.requests).toHaveLength(1);expect(state.requests[0].body).toEqual({accessVersion:1,capabilityOverrides:{'price.edit':false}});expect(state.requests[0].key).toBeTruthy();
 expect(state.target.capabilities).toEqual(['catalog.edit','channel.publish']);
});

test('malformed permission receipt freezes intent and retries the exact key without applying a second change',async({page})=>{
 const state=await fixture(page,'ambiguous'),form=await state.open();
 await form.getByRole('combobox',{name:'Stok düzeltme',exact:true}).selectOption('allow');
 await form.getByRole('button',{name:'İzinleri kaydet ve oturumları kapat',exact:true}).click();
 const retry=form.getByRole('button',{name:'Aynı izin işlemini yeniden dene',exact:true});await expect(retry).toBeVisible();
 await expect(form.getByRole('combobox',{name:'Stok düzeltme',exact:true})).toBeDisabled();await expect(form.getByRole('button',{name:'Vazgeç',exact:true})).toBeDisabled();
 await retry.click();await expect(page.getByText('İşlem izinleri güncellendi. Hedef kullanıcının oturumları kapatıldı.',{exact:true})).toBeVisible();
 expect(state.requests).toHaveLength(2);expect(state.requests[1]).toEqual(state.requests[0]);expect(state.target.accessVersion).toBe(2);
});

test('stale permission review requires explicit current-state reload and never silently overwrites another admin',async({page})=>{
 const state=await fixture(page),form=await state.open();
 await form.getByRole('combobox',{name:'Fiyat değiştirme',exact:true}).selectOption('deny');
 state.target.capabilityOverrides={'channel.publish':false};state.target.accessVersion=2;state.target.capabilities=effective(state.target);
 await form.getByRole('button',{name:'İzinleri kaydet ve oturumları kapat',exact:true}).click();
 await expect(form.getByRole('alert')).toContainText('erişimi değişti');
 await form.getByRole('button',{name:'Güncel izinleri yeniden yükle',exact:true}).click();
 const fresh=await state.open();await expect(fresh.getByRole('combobox',{name:'Kanalda yayımlama',exact:true})).toHaveValue('deny');await expect(fresh.getByRole('combobox',{name:'Fiyat değiştirme',exact:true})).toHaveValue('default');
 expect(state.requests).toHaveLength(1);expect(state.target.accessVersion).toBe(2);
});

test('F5 after an unknown response reads committed permissions and does not automatically send another grant',async({page})=>{
 const state=await fixture(page,'ambiguous'),form=await state.open();await form.getByRole('combobox',{name:'Fiyat değiştirme',exact:true}).selectOption('deny');
 await form.getByRole('button',{name:'İzinleri kaydet ve oturumları kapat',exact:true}).click();await expect(form.getByRole('button',{name:'Aynı izin işlemini yeniden dene',exact:true})).toBeVisible();
 await page.reload();await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ayarlar',exact:true}).click();
 const fresh=await state.open();await expect(fresh.getByRole('combobox',{name:'Fiyat değiştirme',exact:true})).toHaveValue('deny');expect(state.requests).toHaveLength(1);expect(state.target.accessVersion).toBe(2);
});

test('changing own product permissions ends the revoked session and keeps user management role separate',async({page})=>{
 const state=await fixture(page,'self'),form=await state.open();await form.getByRole('combobox',{name:'Ürün bilgisi düzenleme',exact:true}).selectOption('deny');
 await expect(form.getByText(/Kendi oturumunuz da kapanır/)).toBeVisible();await form.getByRole('button',{name:'İzinleri kaydet ve oturumları kapat',exact:true}).click();
 await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();expect(state.target.role).toBe('admin');expect(state.target.capabilities).not.toContain('catalog.edit');expect(state.requests).toHaveLength(1);
});
