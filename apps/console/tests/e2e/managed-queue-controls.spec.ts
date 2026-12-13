import {test,expect,type Page,type Route} from '@playwright/test';
import {createHash,randomUUID} from 'node:crypto';

// Run in the secure-entry build (NEXT_PUBLIC_API_URL=/api). The HTTPS origin is
// intercepted before network access; only GET assets reach the local build.
// No browser security override, certificate installation or provider is used.
const secureOrigin='https://inventory.synthetic.invalid';
const local=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const companyId='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',actorId='fd41e773-5d28-4d2e-974c-4a50e4a8f756';
const actor={id:actorId,name:'Synthetic queue owner',email:'queue@example.invalid',role:'admin'};
const journalKey=`inventory.managed-job-operation.${companyId}.${actorId}`;
type Item={id:string;name:string;model_code:string;status:string;job_id:string;job_status:string;canRetry:boolean;canCancel:boolean;reason:string|null;phase:string;last_error:null;revision:number;last_synced_revision:number;provider_approved_at:null;updated_at:string};
function item(model:string,status='blocked'):Item{return{id:randomUUID(),name:'Synthetic '+model,model_code:model,status,job_id:randomUUID(),job_status:status,canRetry:status==='blocked',canCancel:status==='blocked',reason:null,phase:'prepare',last_error:null,revision:1,last_synced_revision:0,provider_approved_at:null,updated_at:'2026-10-28T00:00:00.000Z'};}
async function fixture(page:Page,{plain=false,lostResponse=false,wrongReceipt=false}={}){
 const origin=plain?local:secureOrigin,rows=[item('SYN-A'),item('SYN-B'),item('SYN-UNKNOWN','unknown'),item('SYN-REVIEW','manual_review')];
 const seen:string[]=[],errors:string[]=[],writes:Array<{action:string;key:string;body:{ids:string[]}}>=[],receipts=new Map<string,unknown>();
 const headers={'access-control-allow-origin':origin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type,X-CSRF-Token,Idempotency-Key','access-control-allow-methods':'GET,POST,OPTIONS'};
 const reply=(route:Route,json:unknown,status=200)=>route.fulfill({status,json,headers});
 page.on('pageerror',error=>errors.push(error.message));
 await page.route('**/*',async route=>{
  const request=route.request(),url=new URL(request.url());
  if(url.origin===secureOrigin&&!url.pathname.startsWith('/api/')){if(request.method()!=='GET'){seen.push('unexpected asset mutation');return route.abort();}const response=await route.fetch({url:local+url.pathname+url.search});return route.fulfill({response});}
  if(url.origin===local&&!url.pathname.startsWith('/api/'))return route.continue();
  if(url.origin!==origin||!url.pathname.startsWith('/api/')){seen.push('unexpected external '+url.origin);return route.abort();}
  if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
  const path=url.pathname.slice(4);seen.push(request.method()+' '+path);
  const operation=/^\/settings\/trendyol\/managed\/operations\/(retry|cancel)\/([^/]+)$/.exec(path);
  if(operation&&request.method()==='GET'){
   const receipt=receipts.get(operation[2]);
   return reply(route,receipt??{state:'unconfirmed',action:operation[1],idempotencyKey:operation[2],actorId,companyId});
  }
  const mutation=/^\/settings\/trendyol\/managed\/jobs\/(retry|cancel)$/.exec(path);
  if(mutation&&request.method()==='POST'){
   expect(plain,'HTTP must never send a managed mutation').toBe(false);expect(request.headers()['x-csrf-token']).toBe('synthetic-csrf');
   const key=request.headers()['idempotency-key'],body=request.postDataJSON() as {ids:string[]};expect(key).toMatch(/^[a-f0-9-]{36}$/);expect(Object.keys(body)).toEqual(['ids']);expect(body.ids.length).toBeGreaterThan(0);expect(body.ids).toEqual([...body.ids].sort());expect(new Set(body.ids).size).toBe(body.ids.length);
   const selected=rows.filter(row=>body.ids.includes(row.job_id));expect(selected).toHaveLength(body.ids.length);expect(selected.every(row=>mutation[1]==='retry'?row.canRetry:row.canCancel)).toBe(true);
   writes.push({action:mutation[1],key,body});
   const status=mutation[1]==='retry'?'pending':'cancelled';
   for(const row of selected){row.status=status;row.job_status=status;row.canRetry=status==='cancelled';row.canCancel=status==='pending';}
   const result={action:mutation[1],idempotencyKey:key,actorId,companyId,requested:body.ids.length,accepted:body.ids.length,rejected:0,items:body.ids.map(id=>({id,status,message:'Synthetic local queue outcome'})),providerContacted:false,recordsDeleted:false};
   receipts.set(key,{state:'committed',action:mutation[1],idempotencyKey:key,actorId,companyId,requestHash:wrongReceipt?'0'.repeat(64):createHash('sha256').update(JSON.stringify(body)).digest('hex'),result});
   if(lostResponse)return route.abort('failed');
   return reply(route,result,201);
  }
  if(request.method()!=='GET'){seen.push('unexpected mutation '+path);return route.abort();}
  const list={items:[],total:0,pageCursor:'synthetic.queue.page',nextCursor:null,asOf:'2026-10-28T00:00:00.000001Z'};
  const values:Record<string,unknown>={
   '/auth/me':{user:actor,csrfToken:'synthetic-csrf'},'/auth/status':{setupRequired:false},
   '/company/profile':{productName:'Zentra Inventory',company:{id:companyId,slug:'synthetic',displayName:'Synthetic queue company',accountKind:'owner-free'},features:{managedNewProducts:true}},
   '/dashboard':{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0},
   '/settings/status':{environment:'synthetic',payment:{mode:'disabled'},trendyol:{configured:false,writesEnabled:false}},'/backups/status':{available:false},'/sync/jobs':{items:[]},
   '/settings/trendyol/credential-entry':{available:false,companyId,reason:'SECURE_ENTRY_NOT_CONFIGURED'},
   '/products':list,'/inventory/movements':list,'/audit':list,'/users':{items:[]},
   '/settings/trendyol/managed':{enabled:true,configurationActionsAllowed:true,actorId,companyId,writesEnabled:false,ordersEnabled:false,items:rows},
  };
  if(Object.hasOwn(values,path))return reply(route,values[path]);
  seen.push('unexpected API '+path);return route.abort();
 });
 const open=async()=>{await page.getByRole('navigation').getByRole('button',{name:/^.r.nler$/}).click();await expect(page.getByRole('checkbox',{name:/^SYN-A /})).toBeVisible();};
 await page.goto(origin);
 // Exercise the real main-page settings navigation first. Managed new-product
 // controls belong to Products; the legacy Settings panel is left unchanged.
 await page.getByRole('navigation').getByRole('button',{name:'Ayarlar',exact:true}).click();await open();
 const pane=page.locator('section.panel').filter({has:page.getByRole('checkbox',{name:/^SYN-A /})});
 const choose=(model:string)=>pane.getByRole('checkbox',{name:new RegExp('^'+model+' ')});
 const cancel=pane.getByRole('button',{name:/durdur$/}),retry=pane.getByRole('button',{name:/yeniden dene$/}),check=pane.getByRole('button',{name:/salt okunur kontrol et$/});
 return{rows,seen,errors,writes,receipts,pane,choose,cancel,retry,check,open,refresh:pane.getByRole('button',{name:/durumunu yenile$/})};
}

test('rendered main page cancels a selected set once on double click and retries one explicit current job',async({page})=>{
 const f=await fixture(page);expect(await page.evaluate(()=>window.isSecureContext&&location.protocol==='https:')).toBe(true);
 await expect(f.choose('SYN-UNKNOWN')).toBeDisabled();await expect(f.choose('SYN-REVIEW')).toBeDisabled();
 await expect(f.choose('SYN-A')).toBeEnabled();await f.choose('SYN-A').check();await f.choose('SYN-B').check();await expect(f.cancel).toBeEnabled();
 const selected=[f.rows[0].job_id,f.rows[1].job_id].sort();await f.cancel.evaluate((button:HTMLButtonElement)=>{button.click();button.click();});
 await expect.poll(()=>f.writes.length).toBe(1);await expect(f.choose('SYN-A')).not.toBeChecked();await expect(f.choose('SYN-A')).toBeEnabled();expect(f.writes[0].body.ids).toEqual(selected);
 expect(f.rows[2].status).toBe('unknown');expect(f.rows[3].status).toBe('manual_review');await expect(f.choose('SYN-UNKNOWN')).toBeDisabled();
 await f.choose('SYN-A').check();await expect(f.retry).toBeEnabled();await f.retry.click();await expect.poll(()=>f.writes.length).toBe(2);await expect(f.choose('SYN-A')).not.toBeChecked();
 expect(f.writes[1].action).toBe('retry');expect(f.writes[1].body.ids).toEqual([f.rows[0].job_id]);expect(f.writes[1].key).not.toBe(f.writes[0].key);expect(f.rows[1].status).toBe('cancelled');
 expect(await page.evaluate(key=>sessionStorage.getItem(key),journalKey)).toBeNull();expect(f.errors).toEqual([]);expect(f.seen.filter(value=>value.startsWith('unexpected'))).toEqual([]);
});

test('a lost POST response survives F5 and only matching GET operation readback completes it',async({page})=>{
 const f=await fixture(page,{lostResponse:true});await expect(f.choose('SYN-A')).toBeEnabled();await f.choose('SYN-A').check();await f.cancel.click();await expect(f.check).toBeVisible();await expect(f.check).toBeEnabled();expect(f.writes).toHaveLength(1);
 const before=await page.evaluate(key=>sessionStorage.getItem(key),journalKey);expect(JSON.parse(before!).body.ids).toEqual([f.rows[0].job_id]);
 await page.reload();await f.open();await expect(f.check).toBeVisible();await expect(f.check).toBeEnabled();expect(f.writes).toHaveLength(1);expect(f.seen.filter(value=>value.startsWith('GET /settings/trendyol/managed/operations/'))).toHaveLength(0);expect(await page.evaluate(key=>sessionStorage.getItem(key),journalKey)).toBe(before);
 await f.check.click();await expect(f.check).toHaveCount(0);expect(f.writes).toHaveLength(1);expect(f.seen.filter(value=>value.startsWith('GET /settings/trendyol/managed/operations/'))).toHaveLength(1);expect(await page.evaluate(key=>sessionStorage.getItem(key),journalKey)).toBeNull();expect(f.errors).toEqual([]);expect(f.seen.filter(value=>value.startsWith('unexpected'))).toEqual([]);
});

test('a mismatched readonly receipt preserves the exact pending intent without resending',async({page})=>{
 const f=await fixture(page,{lostResponse:true,wrongReceipt:true});await expect(f.choose('SYN-A')).toBeEnabled();await f.choose('SYN-A').check();await f.cancel.click();await expect(f.check).toBeEnabled();const saved=await page.evaluate(key=>sessionStorage.getItem(key),journalKey);
 await page.reload();await f.open();await expect(f.check).toBeEnabled();await f.check.click();await expect(f.check).toBeEnabled();expect(f.writes).toHaveLength(1);expect(await page.evaluate(key=>sessionStorage.getItem(key),journalKey)).toBe(saved);await expect(f.choose('SYN-B')).toBeDisabled();expect(f.errors).toEqual([]);
});

test('refresh drops stale job IDs instead of silently selecting a new revision',async({page})=>{
 const f=await fixture(page);await expect(f.choose('SYN-A')).toBeEnabled();await f.choose('SYN-A').check();await expect(f.cancel).toBeEnabled();const stale=f.rows[0].job_id;f.rows[0].job_id=randomUUID();f.rows[0].revision++;
 await f.refresh.click();await expect(f.choose('SYN-A')).not.toBeChecked();await expect(f.cancel).toBeDisabled();await expect(f.retry).toBeDisabled();expect(f.writes).toHaveLength(0);
 await expect(f.choose('SYN-A')).toBeEnabled();await f.choose('SYN-A').check();await expect(f.cancel).toBeEnabled();await f.cancel.click();await expect.poll(()=>f.writes.length).toBe(1);expect(f.writes[0].body.ids).toEqual([f.rows[0].job_id]);expect(f.writes[0].body.ids).not.toContain(stale);expect(f.errors).toEqual([]);expect(f.seen.filter(value=>value.startsWith('unexpected'))).toEqual([]);
});

test('plain local HTTP cannot enable queue writes even when status advertises server approval',async({page})=>{
 const f=await fixture(page,{plain:true});expect(await page.evaluate(()=>location.protocol)).toBe('http:');await expect(f.choose('SYN-A')).toBeDisabled();await expect(f.choose('SYN-B')).toBeDisabled();await expect(f.cancel).toBeDisabled();await expect(f.retry).toBeDisabled();await f.cancel.evaluate((button:HTMLButtonElement)=>button.click());expect(f.writes).toHaveLength(0);expect(f.seen.filter(value=>value.startsWith('POST'))).toEqual([]);expect(f.errors).toEqual([]);expect(f.seen.filter(value=>value.startsWith('unexpected'))).toEqual([]);
});
