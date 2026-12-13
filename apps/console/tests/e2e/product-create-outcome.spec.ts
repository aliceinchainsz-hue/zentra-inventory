import { fillProductWizard, wizardStep } from './fixtures/product-wizard';
import { unavailableLocalBackups } from './fixtures/local-backup-status';
import { test,expect,type Page,type Route } from '@playwright/test';
const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api';
const origin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const journal='zentra.console.operations.v1',preservedSignature='a'.repeat(64);
const dialog=(page:Page)=>page.getByRole('dialog',{name:'Yeni ürün',exact:true});
type Outcome={kind:'valid'|'missing'|'wrong-model'|'bad-variant'|'malformed'|'network'|'definite'|'current';hold?:boolean};
async function fixture(page:Page,outcomes:Outcome[],fillForm=true){
  const writes:{path:string;key:string|undefined;body:Record<string,unknown>}[]=[],blocked:string[]=[],pageErrors:string[]=[];
  const held:{route:Route;value:unknown;status:number}[]=[];
  const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type, X-CSRF-Token, Idempotency-Key','access-control-allow-methods':'GET,POST,OPTIONS'};
  const reply=(route:Route,value:unknown,status=200)=>route.fulfill({status,json:value,headers});
  await page.addInitScript(({journal,preservedSignature,key})=>{if(sessionStorage.getItem(journal)===null)sessionStorage.setItem(journal,JSON.stringify({[preservedSignature]:{key}}));},{journal,preservedSignature,key:id(90)});
  page.on('pageerror',error=>pageErrors.push(error.message));
  await page.route('**/*',async route=>{
    if (await unavailableLocalBackups(route, apiBase, new URL(page.url()).origin)) return;
    const request=route.request(),url=new URL(request.url()),api=new URL(apiBase);
    if(url.origin!==api.origin||!url.pathname.startsWith(api.pathname+'/')){
      if(url.origin===origin&&['GET','HEAD'].includes(request.method()))return route.continue();blocked.push(request.method()+' '+url.pathname);return route.abort('blockedbyclient');
    }
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const path=url.pathname.slice(api.pathname.length);
    if(request.method()!=='GET'){
      if(request.method()!=='POST'||path!=='/products'){blocked.push(request.method()+' '+path);return route.abort('blockedbyclient');}
      const body=request.postDataJSON() as Record<string,unknown>,key=request.headers()['idempotency-key'];writes.push({path,key,body});
      expect(key).toMatch(/^[\da-f-]{36}$/i);expect(request.headers()['x-csrf-token']).toBe('synthetic-creator-csrf');
      const outcome=outcomes.shift();if(!outcome){blocked.push('Unplanned creation POST');return route.abort('blockedbyclient');}
      if(outcome.kind==='network')return route.abort('failed');
      const variants=(body.variants as Record<string,unknown>[]).map((v,n)=>{const {initialStock,...rest}=v;return {...rest,id:id(n+2),listPriceCents:v.listPriceCents??v.priceCents,balance:initialStock,reserved:0,safety:0,allocated:0,available:initialStock,version:1,suspended:false,trendyolStatus:'not_connected'};});
      let value:unknown={...body,id:id(1),status:'draft',websitePublished:false,trendyolDesired:false,version:1,variants};let status=200;
      if(outcome.kind==='missing')value={ok:false};
      if(outcome.kind==='wrong-model')value={...(value as object),modelCode:'OTHER-MODEL'};
      if(outcome.kind==='bad-variant')value={...(value as object),variants:[{...variants[0],id:null}]};
      if(outcome.kind==='malformed')return route.fulfill({status:200,body:'{',headers:{...headers,'content-type':'application/json'}});
      if(outcome.kind==='definite'){value={message:'Synthetic model collision',code:'MODEL_CONFLICT'};status=409;}
      if(outcome.kind==='current')value={...(value as object),name:'Later edited product',status:'archived',version:7,variants:[{...variants[0],sku:'LATER-SKU',priceCents:15000,listPriceCents:null,balance:-2,available:0,version:6}]};
      if(outcome.hold){held.push({route,value,status});return;}return reply(route,value,status);
    }
    const responses:Record<string,unknown>={
      '/company/profile':{productName:'Zentra Inventory',company:{id:'11111111-1111-4111-8111-111111111111',slug:'default-company',displayName:'Default Company',accountKind:'owner-free'}},
      '/auth/me':{user:{id:id(99),name:'Synthetic creator',email:'creator@example.invalid',role:'admin'},csrfToken:'synthetic-creator-csrf'},
      '/dashboard':{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0},'/sync/jobs':{items:[]},
      '/settings/status':{environment:'synthetic',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}},
      '/products':{items:[],total:0,pageCursor:'synthetic.empty.products',nextCursor:null,asOf:'2026-10-08T00:00:00.000001Z'},
      '/inventory/movements':{items:[],total:0,pageCursor:'synthetic.empty.movements',nextCursor:null,asOf:'2026-10-08T00:00:00.000001Z'},
    };
    if(!Object.hasOwn(responses,path)){blocked.push('Unexpected GET '+path);return route.abort('blockedbyclient');}return reply(route,responses[path]);
  });
  await page.goto('/');await expect(page.locator('.stats-grid')).toBeVisible();await page.getByRole('button',{name:'Yeni ürün',exact:true}).click();
  if(!fillForm)return {writes,blocked,pageErrors,held,reply};
  await fillProductWizard(page,{name:'Synthetic new product',modelCode:'SYN-CREATE',sku:'SYN-SKU',barcode:'000Synthetic',stock:'2'});
  return {writes,blocked,pageErrors,held,reply};
}
const fields=(page:Page)=>dialog(page).locator('input,textarea').evaluateAll(controls=>controls.map(c=>(c as HTMLInputElement).value));
const entries=async(page:Page)=>{const value=await page.evaluate(({journal,actor})=>({legacy:JSON.parse(sessionStorage.getItem(journal)!),pending:JSON.parse(sessionStorage.getItem(`zentra.local.pending.v1:product:${actor}:catalog`)||'null')}),{journal,actor:id(99)});if(value.pending){expect(Object.keys(value.pending).sort()).toEqual(['key','signature']);expect(value.pending.signature).toMatch(/^[a-f0-9]{64}$/);return {...value.legacy,[value.pending.signature]:{key:value.pending.key}};}return value.legacy;};
const save=(page:Page)=>dialog(page).getByRole('button',{name:/^(Ürünü oluştur|Aynı ürün işlemini yeniden dene)$/});
for(const kind of ['missing','wrong-model','bad-variant','malformed','network'] as const)test(kind+': keeps exact draft/key until explicit retry, then completes normally',async({page})=>{
  const state=await fixture(page,[{kind},{kind:'valid'}]),original=await fields(page);await save(page).click();
  await expect(dialog(page).getByRole('alert')).toBeVisible();await expect(save(page)).toBeEnabled();expect(await fields(page)).toEqual(original);expect(state.writes).toHaveLength(1);
  await expect(page.locator('main.main-content > .notice.success')).toHaveCount(0);
  const pending=await entries(page);expect(Object.keys(pending)).toHaveLength(2);expect(pending[preservedSignature]).toEqual({key:id(90)});
  expect(Object.values(pending).every(value=>Object.keys(value as object).join(',')==='key')).toBe(true);
  await save(page).click();await expect(dialog(page)).toHaveCount(0);expect(state.writes).toHaveLength(2);expect(state.writes[1]).toEqual(state.writes[0]);
  expect(await entries(page)).toEqual({[preservedSignature]:{key:id(90)}});await expect(page.getByText('Ürün ve varyantları oluşturuldu.',{exact:true})).toBeVisible();expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('closing the uncertain form and navigating back requires explicit resume and sends no creation automatically',async({page})=>{
  const state=await fixture(page,[{kind:'missing'}]);await save(page).click();await expect(dialog(page).getByRole('alert')).toBeVisible();const pending=await entries(page);
  page.once('dialog',prompt=>prompt.accept());await dialog(page).getByRole('button',{name:'Kapat',exact:true}).click();await expect(dialog(page)).toHaveCount(0);
  const nav=page.getByRole('navigation',{name:'Ana menü',exact:true});await nav.getByRole('button',{name:'Ürünler',exact:true}).click();await nav.getByRole('button',{name:'Genel bakış',exact:true}).click();
  await page.getByRole('button',{name:'Yeni ürün',exact:true}).click();await expect(dialog(page).getByRole('button',{name:'Taslağı sürdür',exact:true})).toBeVisible();expect(state.writes).toHaveLength(1);await dialog(page).getByRole('button',{name:'Taslağı sürdür',exact:true}).click();await expect(dialog(page).getByLabel('Ürün adı *',{exact:true})).toHaveValue('Synthetic new product');
  expect(await entries(page)).toEqual(pending);expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('a valid current detail after intervening changes still confirms the same operation',async({page})=>{
  const state=await fixture(page,[{kind:'current'}]);await save(page).click();await expect(dialog(page)).toHaveCount(0);expect(state.writes).toHaveLength(1);expect(await entries(page)).toEqual({[preservedSignature]:{key:id(90)}});expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('double click during a pending normal creation dispatches once',async({page})=>{
  const state=await fixture(page,[{kind:'valid',hold:true}]);await save(page).dblclick();await expect.poll(()=>state.held.length).toBe(1);expect(state.writes).toHaveLength(1);
  await expect(dialog(page).getByRole('button',{name:'Kapat',exact:true})).toBeDisabled();await state.reply(state.held[0].route,state.held[0].value);await expect(dialog(page)).toHaveCount(0);expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('definite server rejection stays visible and permits abandoning the form',async({page})=>{
  const state=await fixture(page,[{kind:'definite'}]);const original=await fields(page);await save(page).click();await expect(dialog(page).getByRole('alert')).toContainText('Synthetic model collision');expect(await fields(page)).toEqual(original);
  page.once('dialog',prompt=>prompt.accept());await dialog(page).getByRole('button',{name:'Kapat',exact:true}).click();expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});

async function catalogProductLeave(page:Page,action:'close'|'cancel'|'escape'){
 if(action==='escape')await page.keyboard.press('Escape');else await dialog(page).getByRole('button',{name:'Kapat',exact:true}).click();
}
for(const action of ['close','escape']as const)test(`catalog-close/new/${action}: asks, preserves exact raw draft on dismissal and resumes only explicitly`,async({page})=>{
 const state=await fixture(page,[]),raw=await fields(page),journalBefore=await entries(page);let prompts=0,accept=false;
 page.on('dialog',async prompt=>{expect(prompt.type()).toBe('confirm');++prompts;if(accept)await prompt.accept();else await prompt.dismiss();});
 await catalogProductLeave(page,action);expect(prompts).toBe(1);await expect(dialog(page)).toBeVisible();expect(await fields(page)).toEqual(raw);expect(await entries(page)).toEqual(journalBefore);expect(state.writes).toHaveLength(0);
 accept=true;await catalogProductLeave(page,action);await expect(dialog(page)).toHaveCount(0);expect(prompts).toBe(2);await page.getByRole('button',{name:'Yeni ürün',exact:true}).click();await expect(dialog(page).getByRole('button',{name:'Taslağı sürdür',exact:true})).toBeVisible();expect(state.writes).toHaveLength(0);await dialog(page).getByRole('button',{name:'Taslağı sürdür',exact:true}).click();expect(await fields(page)).toEqual(raw);expect(await entries(page)).toEqual(journalBefore);expect(state.writes).toHaveLength(0);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/new/raw: every field including whitespace is protected; exact restoration closes cleanly',async({page})=>{
 const state=await fixture(page,[],false),controls=dialog(page).locator('input[name]:not([type=file]):not([type=radio]),textarea[name]'),opening=await controls.evaluateAll(items=>items.map(item=>(item as HTMLInputElement).value));let prompts=0;page.on('dialog',async p=>{++prompts;await p.dismiss();});
 await fillProductWizard(page,{name:'Synthetic raw',modelCode:'SYN-RAW',sku:'SYN-RAW-M',barcode:'000Raw'});
 const count=await controls.count();for(let i=0;i<count;++i){const c=controls.nth(i);await wizardStep(page,await c.evaluate(item=>Number(item.closest('[data-step]')?.getAttribute('data-step'))));const before=await c.inputValue(),max=Number(await c.getAttribute('maxlength')),changed=max>0&&before.length>=max?before.slice(0,-1)+' ':before+' ';await c.fill(changed);await catalogProductLeave(page,'close');expect(prompts).toBe(i+1);await expect(c).toHaveValue(changed);await c.fill(before);}
 for(let i=count-1;i>=0;--i){const c=controls.nth(i);await wizardStep(page,await c.evaluate(item=>Number(item.closest('[data-step]')?.getAttribute('data-step'))));await c.fill(opening[i]);}
 await catalogProductLeave(page,'escape');await expect(dialog(page)).toHaveCount(0);expect(prompts).toBe(count);expect(state.writes).toHaveLength(0);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/new/structure: adding an empty variant is dirty; add-remove restores opening form despite fresh internal key',async({page})=>{
 const state=await fixture(page,[],false);let prompts=0;page.on('dialog',async p=>{++prompts;await p.dismiss();});
 const enter=async()=>{await wizardStep(page,0);for(const[label,value]of [['Ürün adı *','Temporary'],['Merkezi kategori *','Test'],['Marka *','ZN'],['Model kodu *','TEMP']]as const)await dialog(page).getByLabel(label,{exact:true}).fill(value);await wizardStep(page,1);};
 const clear=async()=>{await wizardStep(page,0);for(const label of ['Ürün adı *','Merkezi kategori *','Marka *','Model kodu *'])await dialog(page).getByLabel(label,{exact:true}).fill('');};
 await enter();await dialog(page).getByRole('button',{name:'Varyant ekle',exact:true}).click();await expect(dialog(page).locator('[data-step="1"] fieldset')).toHaveCount(2);await clear();await catalogProductLeave(page,'close');expect(prompts).toBe(1);
 await enter();await dialog(page).getByRole('button',{name:'Varyantı kaldır',exact:true}).first().click();await expect(dialog(page).locator('[data-step="1"] fieldset')).toHaveCount(1);await clear();await catalogProductLeave(page,'close');await expect(dialog(page)).toHaveCount(0);expect(prompts).toBe(1);expect(state.writes).toHaveLength(0);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/new/uncertain: dismissal retains raw fields and original journal; explicit close never auto-dispatches',async({page})=>{
 const state=await fixture(page,[{kind:'missing'}]);await save(page).click();await expect(dialog(page).getByRole('alert')).toBeVisible();const raw=await fields(page),pending=await entries(page);let prompts=0,accept=false;page.on('dialog',async p=>{++prompts;if(accept)await p.accept();else await p.dismiss();});
 await catalogProductLeave(page,'escape');expect(prompts).toBe(1);expect(await fields(page)).toEqual(raw);expect(await entries(page)).toEqual(pending);accept=true;await catalogProductLeave(page,'close');await expect(dialog(page)).toHaveCount(0);expect(prompts).toBe(2);expect(await entries(page)).toEqual(pending);expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('catalog-close/new/sending: close controls and Escape cannot abandon admitted creation; confirmed response closes without prompt',async({page})=>{
 const state=await fixture(page,[{kind:'valid',hold:true}]);let prompts=0;page.on('dialog',async p=>{++prompts;await p.dismiss();});await save(page).click();await expect.poll(()=>state.held.length).toBe(1);await expect(dialog(page).getByRole('button',{name:'Kapat',exact:true})).toBeDisabled();await expect(dialog(page).getByRole('button',{name:'Geri',exact:true})).toBeDisabled();await page.keyboard.press('Escape');await expect(dialog(page)).toBeVisible();expect(prompts).toBe(0);await state.reply(state.held[0].route,state.held[0].value);await expect(dialog(page)).toHaveCount(0);expect(prompts).toBe(0);expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});

async function addSecondVariant(page:Page){
 await wizardStep(page,1);await dialog(page).getByRole('button',{name:'Varyant ekle',exact:true}).click();const second=dialog(page).locator('[data-step="1"] fieldset').nth(1);
 await second.getByLabel('SKU *',{exact:true}).fill('SYN-SECOND');await second.getByLabel('Barkod *',{exact:true}).fill('000Second');await second.getByLabel('Renk',{exact:true}).fill('Mavi');await second.getByLabel('Beden',{exact:true}).fill('L');await wizardStep(page,2);await dialog(page).getByLabel('Web satış fiyatı (₺) *',{exact:true}).nth(1).fill('120,00');
}
test('product-flight/held-success: pending fields and row changes cannot become an erased second draft',async({page})=>{
 const state=await fixture(page,[{kind:'valid',hold:true}]);await addSecondVariant(page);const raw=await fields(page);await save(page).click();await expect.poll(()=>state.held.length).toBe(1);
 const controls=dialog(page).locator('input,textarea'),enabled=await controls.evaluateAll(items=>items.map(item=>item.matches(':enabled')));
 const add=dialog(page).getByRole('button',{name:'Varyant ekle',exact:true,includeHidden:true}),remove=dialog(page).getByRole('button',{name:'Varyantı kaldır',exact:true,includeHidden:true});const addEnabled=await add.isEnabled(),removeEnabled=await remove.first().isEnabled();
 if(enabled[0])await dialog(page).getByLabel('Ürün adı *',{exact:true}).fill('NEW UNSENT PRODUCT WHILE PENDING');
 if(addEnabled)await add.click();if(removeEnabled)await remove.first().click();
 expect(state.writes[0].body.name).toBe('Synthetic new product');expect(state.writes[0].body.variants).toHaveLength(2);expect(state.writes).toHaveLength(1);
 if(!enabled.some(Boolean)&&!addEnabled&&!removeEnabled)expect(await fields(page)).toEqual(raw);
 await state.reply(state.held[0].route,state.held[0].value);await expect(dialog(page)).toHaveCount(0);await page.getByRole('button',{name:'Yeni ürün',exact:true}).click();await expect(dialog(page).getByLabel('Ürün adı *',{exact:true})).toHaveValue('');await expect(dialog(page).locator('[data-step="1"] fieldset')).toHaveCount(1);
 expect({enabled,addEnabled,removeEnabled},'Pending original success could erase newly editable fields or row changes').toEqual({enabled:enabled.map(()=>false),addEnabled:false,removeEnabled:false});expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);expect(await entries(page)).toEqual({[preservedSignature]:{key:id(90)}});
});
test('product-flight/uncertain: all fields and row controls reopen with exact raw draft and explicit same-key retry',async({page})=>{
 const state=await fixture(page,[{kind:'missing',hold:true},{kind:'valid'}]);await addSecondVariant(page);await wizardStep(page,0);await dialog(page).getByLabel('Açıklama',{exact:true}).fill(' Raw description ');await wizardStep(page,2);const raw=await fields(page),openingEnabled=await dialog(page).locator('input,textarea').evaluateAll(items=>items.map(item=>item.matches(':enabled')));await save(page).click();await expect.poll(()=>state.held.length).toBe(1);const pending=await entries(page);
 await expect(dialog(page).locator('input,textarea').first()).toBeDisabled();await expect(dialog(page).getByRole('button',{name:'Varyant ekle',exact:true,includeHidden:true})).toBeDisabled();await expect(dialog(page).getByRole('button',{name:'Varyantı kaldır',exact:true,includeHidden:true}).first()).toBeDisabled();
 await state.reply(state.held[0].route,state.held[0].value);await expect(dialog(page).getByRole('alert')).toBeVisible();expect(await fields(page)).toEqual(raw);expect(await entries(page)).toEqual(pending);
 expect(await dialog(page).locator('input,textarea').evaluateAll(items=>items.map(item=>item.matches(':enabled')))).toEqual(openingEnabled);await expect(dialog(page).getByRole('button',{name:'Varyant ekle',exact:true,includeHidden:true})).toBeEnabled();await expect(dialog(page).getByRole('button',{name:'Varyantı kaldır',exact:true,includeHidden:true}).first()).toBeEnabled();
 await save(page).click();await expect(dialog(page)).toHaveCount(0);expect(state.writes).toHaveLength(2);expect(state.writes[1]).toEqual(state.writes[0]);expect(await entries(page)).toEqual({[preservedSignature]:{key:id(90)}});expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
test('product-flight/definite: rejection preserves raw form and reopens edits and row changes',async({page})=>{
 const state=await fixture(page,[{kind:'definite',hold:true}]);await addSecondVariant(page);const raw=await fields(page);await save(page).click();await expect.poll(()=>state.held.length).toBe(1);await expect(dialog(page).locator('input,textarea').first()).toBeDisabled();
 await state.reply(state.held[0].route,state.held[0].value,state.held[0].status);await expect(dialog(page).getByRole('alert')).toContainText('Synthetic model collision');expect(await fields(page)).toEqual(raw);
 await wizardStep(page,0);await dialog(page).getByLabel('Ürün adı *',{exact:true}).fill('CORRECTED RAW PRODUCT');await wizardStep(page,1);await dialog(page).getByRole('button',{name:'Varyant ekle',exact:true,includeHidden:true}).click();await expect(dialog(page).locator('[data-step="1"] fieldset')).toHaveCount(3);await dialog(page).getByRole('button',{name:'Varyantı kaldır',exact:true,includeHidden:true}).last().click();await expect(dialog(page).locator('[data-step="1"] fieldset')).toHaveCount(2);expect(state.writes).toHaveLength(1);expect(state.blocked).toEqual([]);expect(state.pageErrors).toEqual([]);
});
