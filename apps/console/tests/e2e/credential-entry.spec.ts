import { test, expect, type Page, type Route } from '@playwright/test';
import { randomUUID } from 'node:crypto';
const origin='https://inventory.synthetic.invalid',local=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const binding={companyId:'a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',sellerId:'123',environment:'stage'};
const actor={id:'fd41e773-5d28-4d2e-974c-4a50e4a8f756',name:'Synthetic owner',email:'synthetic@example.invalid',role:'admin'};
async function fixture(page:Page,{available=true,statusForeign=false,plain=false}={}){
  let version=0,configured=false,submitMode:'valid'|'malformed'|'hold'|'error'='valid',prepareMode:'valid'|'hold'='valid';
  const seen:string[]=[],held:Route[]=[],errors:string[]=[],receipts=new Map<string,unknown>();
  const headers={'access-control-allow-origin':plain?local:origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type,X-CSRF-Token,Idempotency-Key','access-control-allow-methods':'GET,POST,OPTIONS'};
  const reply=(r:Route,b:unknown,status=200)=>r.fulfill({status,json:b,headers});
  page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',async route=>{
    const r=route.request(),u=new URL(r.url());
    if(u.origin===origin&&!u.pathname.startsWith('/api/')){if(r.method()!=='GET')return route.abort();const response=await route.fetch({url:local+u.pathname+u.search});return route.fulfill({response});}
    if(u.origin===local&&!u.pathname.startsWith('/api/'))return route.continue();
    if(u.origin!==(plain?local:origin)||!u.pathname.startsWith('/api/')){seen.push('unexpected-external');return route.abort();}
    if(r.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const path=u.pathname.slice(4);seen.push(r.method()+' '+path);
    if(path==='/backups/status'&&r.method()==='GET')return reply(route,{available:false});
    if(path==='/auth/me')return reply(route,{user:actor,csrfToken:'synthetic-csrf'});
    if(path==='/auth/status')return reply(route,{setupRequired:false});
    if(path==='/auth/logout')return reply(route,{ok:true});
    if(path==='/company/profile')return reply(route,{productName:'Zentra Inventory',company:{id:binding.companyId,slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}});
    if(path==='/dashboard')return reply(route,{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0});
    if(path==='/settings/status')return reply(route,{environment:'synthetic',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}});
    if(path==='/sync/jobs')return reply(route,{items:[]});
    if(path==='/users')return reply(route,{items:[{...actor,active:true}]});
    if(path==='/products'||path==='/inventory/movements'||path==='/audit')return reply(route,{items:[],total:0,pageCursor:'synthetic.empty.one',nextCursor:null,asOf:'2026-10-08T16:00:00.000001Z'});
    if(path==='/settings/trendyol/credential-entry')return reply(route,available?{...binding,...(statusForeign?{companyId:'b87089dd-4fcb-4f22-9795-a1caf3f1447b'}:{}),available:true,configured,version,pending:false,writesEnabled:false,providerContacted:false}:{available:false,companyId:binding.companyId,reason:'SECURE_ENTRY_NOT_CONFIGURED'});
    if(path==='/settings/trendyol/credential-entry/prepare'){
      if(prepareMode==='hold'){held.push(route);return;}
      const body=r.postDataJSON();expect(body.companyId).toBe(binding.companyId);expect(body.sellerId).toBe('123');
      expect(r.headers()['x-csrf-token']).toBe('synthetic-csrf');
      return reply(route,{...binding,challengeId:randomUUID(),version,action:body.action,expiresAt:new Date(Date.now()+120_000).toISOString()},201);
    }
    if(path==='/settings/trendyol/credential-entry/submit'||path==='/settings/trendyol/credential-entry/revoke'){
      const body=r.postDataJSON();expect(r.headers()['x-csrf-token']).toBe('synthetic-csrf');
      if(body.action==='store'){expect(body.apiKey).toBe('synthetic-key');expect(body.apiSecret).toBe('synthetic-secret');}else{expect(body.apiKey).toBeUndefined();expect(body.apiSecret).toBeUndefined();}
      configured=body.action==='store';version++;
      const receipt={...binding,challengeId:body.challengeId,version,action:body.action,configured,writesEnabled:false,providerContacted:false};receipts.set(body.challengeId,receipt);
      if(submitMode==='hold'){held.push(route);return;}
      if(submitMode==='error')return reply(route,{message:'synthetic-secret must never render'},500);
      return reply(route,submitMode==='malformed'?{...receipt,sellerId:'456'}:receipt,201);
    }
    if(path.startsWith('/settings/trendyol/credential-entry/receipts/'))return reply(route,receipts.get(path.split('/').at(-1)!));
    if(path==='/settings/trendyol/credential-entry/cancel')return reply(route,{state:'cancelled',challengeId:r.postDataJSON().challengeId});
    seen.push('unexpected '+path);return route.abort();
  });
  await page.goto(plain?local:origin);await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ayarlar',exact:true}).click();
  const pane=page.getByRole('region',{name:'Trendyol güvenli anahtar girişi'});
  return {pane,seen,held,errors,mode:(m:typeof submitMode)=>submitMode=m,prepareMode:(m:typeof prepareMode)=>prepareMode=m,release:async(status=201)=>{await reply(held[0],status===401?{message:'old expired'}:{...binding,challengeId:randomUUID(),version:0,action:'store',expiresAt:new Date(Date.now()+120_000).toISOString()},status).catch(()=>{});}};
}
async function fill(page:Page){await page.getByLabel('API anahtarı',{exact:true}).fill('synthetic-key');await page.getByLabel('API secret',{exact:true}).fill('synthetic-secret');await page.getByLabel('Firma, satıcı numarası ve ortamı kontrol ettim.').check();}
test('secure synthetic browser stores/replaces/revokes without exposing existing values or persisting form values',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'API bilgilerini gir',exact:true}).click();
  await expect(page.getByLabel('API secret',{exact:true})).toHaveAttribute('type','password');await fill(page);
  await f.pane.getByRole('button',{name:'Güvenli saklamaya gönder'}).click();await expect(f.pane.getByText('Kimlik bilgileri şifreli saklandı.',{exact:false})).toBeVisible();
  await f.pane.getByRole('button',{name:'Yeni API bilgileri gir'}).click();await expect(page.getByLabel('API secret',{exact:true})).toHaveValue('');await fill(page);await f.pane.getByRole('button',{name:'Güvenli saklamaya gönder'}).click();
  await expect(f.pane.getByRole('button',{name:'Yeni API bilgileri gir'})).toBeVisible();await f.pane.getByRole('button',{name:'Kayıtlı bilgileri kaldır',exact:true}).click();
  await expect(page.getByLabel('API secret',{exact:true})).toHaveCount(0);await page.getByLabel('Firma, satıcı numarası ve ortamı kontrol ettim.').check();await f.pane.getByRole('button',{name:'Kayıtlı bilgileri kaldır',exact:true}).click();
  await expect(f.pane.getByText('Saklanan bilgiler kaldırıldı.',{exact:false})).toBeVisible();
  const stored=await page.evaluate(()=>JSON.stringify([localStorage,sessionStorage]));expect(stored).not.toContain('synthetic-key');expect(stored).not.toContain('synthetic-secret');expect(f.errors).toEqual([]);expect(f.seen.filter(s=>s.includes('unexpected'))).toEqual([]);
});
test('unavailable, foreign and plain HTTP gates never show credential fields or send a secret request',async({page})=>{
  const f=await fixture(page,{available:false});await expect(f.pane.getByText('Bu ortamda güvenli API bilgisi girişi hazır değil.')).toBeVisible();await expect(page.getByLabel('API secret',{exact:true})).toHaveCount(0);expect(f.seen.some(s=>s.includes('/submit'))).toBe(false);
});
test('foreign status does not invent a firm or open a credential form',async({page})=>{
  const f=await fixture(page,{statusForeign:true});await expect(f.pane.getByText('Güvenli giriş durumu doğrulanamadı.')).toBeVisible();await expect(f.pane.getByRole('button',{name:'API bilgilerini gir',exact:true})).toHaveCount(0);
});
test('HTTP page refuses entry even if the server advertises a prepared gateway',async({page})=>{
  const f=await fixture(page,{plain:true});await expect(f.pane.getByText('Bu ortamda güvenli API bilgisi girişi hazır değil.')).toBeVisible();await expect(page.getByLabel('API secret',{exact:true})).toHaveCount(0);
});
test('cancel clears password inputs and sends only the challenge selector',async({page})=>{
  const f=await fixture(page);await f.pane.getByRole('button',{name:'API bilgilerini gir',exact:true}).click();await fill(page);await f.pane.getByRole('button',{name:'Vazgeç'}).click();await expect(page.getByLabel('API secret',{exact:true})).toHaveCount(0);await expect(f.pane.getByText('Giriş işlemi iptal edildi.')).toBeVisible();expect(f.seen.filter(s=>s.endsWith('/submit'))).toHaveLength(0);
});
test('double click and malformed receipt lock the intent; F5 reconciles without sending secrets again',async({page})=>{
  const f=await fixture(page);f.mode('malformed');await f.pane.getByRole('button',{name:'API bilgilerini gir',exact:true}).click();await fill(page);
  await f.pane.getByRole('button',{name:'Güvenli saklamaya gönder'}).evaluate((e:HTMLButtonElement)=>{e.click();e.click();});
  await expect(f.pane.getByRole('button',{name:'Sonucu kontrol et'})).toBeVisible();expect(f.seen.filter(s=>s.endsWith('/submit'))).toHaveLength(1);
  const stored=await page.evaluate(()=>JSON.stringify(sessionStorage));expect(stored).not.toContain('synthetic-key');expect(stored).not.toContain('synthetic-secret');
  await page.reload();await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ayarlar',exact:true}).click();await page.getByRole('button',{name:'Sonucu kontrol et'}).click();await expect(page.getByText('Saklama sonucu doğrulandı.',{exact:false})).toBeVisible();expect(f.seen.filter(s=>s.endsWith('/submit'))).toHaveLength(1);
});
test('raw server error content never appears; late old prepare reply cannot open fields after navigation',async({page})=>{
  const f=await fixture(page);f.mode('error');await f.pane.getByRole('button',{name:'API bilgilerini gir',exact:true}).click();await fill(page);await f.pane.getByRole('button',{name:'Güvenli saklamaya gönder'}).click();await expect(f.pane.getByText('İşlem sonucu doğrulanamadı.',{exact:false})).toBeVisible();await expect(page.getByText('synthetic-secret must never render')).toHaveCount(0);
});
test('late previous admission 401 cannot expire same-account fresh session or render old secrets',async({page})=>{
  const f=await fixture(page);f.prepareMode('hold');await f.pane.getByRole('button',{name:'API bilgilerini gir',exact:true}).click();await expect.poll(()=>f.held.length).toBe(1);
  await page.getByRole('button',{name:'Çıkış'}).click();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();f.prepareMode('valid');await page.getByRole('button',{name:'Bağlantı durumunu yeniden kontrol et'}).click();await page.getByRole('navigation',{name:'Ana menü'}).getByRole('button',{name:'Ayarlar',exact:true}).click();await f.release(401);
  await expect(page.getByRole('button',{name:'API bilgilerini gir',exact:true})).toBeVisible();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toHaveCount(0);expect(f.errors).toEqual([]);
});
