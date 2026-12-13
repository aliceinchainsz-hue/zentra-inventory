import {test,expect,type Page,type Route} from '@playwright/test';
import {readFile} from 'node:fs/promises';
import {zipSync,strToU8,unzipSync,strFromU8} from 'fflate';
import {syntheticCompanyProfile} from './fixtures/company-profile';
import {unavailableLocalBackups} from './fixtures/local-backup-status';
import {privateListFixture} from './staff-page-fixture';
const apiBase=process.env.ZENTRA_REAL_API_URL||'http://127.0.0.1:4100/api',consoleOrigin=`http://127.0.0.1:${process.env.ZENTRA_E2E_CONSOLE_PORT||3000}`;
const companyId='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',actorId='00000000-0000-4000-8000-000000000099';
const states=['FAILED','PARTIAL_FAILED','BLOCKED','UNKNOWN','MANUAL_REVIEW','SAFETY_STOPPED'] as const;
const labels=['Hata kaydedildi','Kısmi hata kaydedildi','İşlem engellendi','Dış sonuç belirsiz','İnsan incelemesi gerekli','Güvenlik nedeniyle durdu'];
const jobs=states.map((status,i)=>({id:`00000000-0000-4000-8000-${String(i+1).padStart(12,'0')}`,status,statusLabel:labels[i],kind:'publish',modelCode:'SYNTHETIC-'+i,productName:'Sentetik elbise '+i,sku:'SYNTHETIC-SKU-'+i,barcode:'000000'+i}));
const envelope={companyId,actorId,asOf:'2026-10-25T23:00:00.000Z',source:'stored_queue_snapshot',providerContacted:false};
function csvFixture(rows:typeof jobs){return '\uFEFF'+[['jobId','modelCode','status','barcode'],...rows.map(row=>[row.id,row.modelCode,row.status,row.barcode])].map(row=>row.map(value=>'"'+value.replaceAll('"','""')+'"').join(',')).join('\r\n')+'\r\n';}
function workbook(rows:typeof jobs){const declaration='<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',namespace='http://schemas.openxmlformats.org/spreadsheetml/2006/main',relationships='http://schemas.openxmlformats.org/package/2006/relationships',office='http://schemas.openxmlformats.org/officeDocument/2006/relationships',all=[['jobId','modelCode','status','barcode'],...rows.map(row=>[row.id,row.modelCode,row.status,row.barcode])];return Buffer.from(zipSync({
 '[Content_Types].xml':strToU8(declaration+'<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
 '_rels/.rels':strToU8(declaration+`<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/officeDocument" Target="xl/workbook.xml"/></Relationships>`),
 'xl/workbook.xml':strToU8(declaration+`<workbook xmlns="${namespace}" xmlns:r="${office}"><sheets><sheet name="Issues" sheetId="1" r:id="rId1"/></sheets></workbook>`),
 'xl/_rels/workbook.xml.rels':strToU8(declaration+`<Relationships xmlns="${relationships}"><Relationship Id="rId1" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/></Relationships>`),
 'xl/worksheets/sheet1.xml':strToU8(declaration+`<worksheet xmlns="${namespace}"><sheetData>${all.map((row,i)=>`<row r="${i+1}">${row.map((value,c)=>`<c r="${String.fromCharCode(65+c)}${i+1}" t="inlineStr"><is><t>${value}</t></is></c>`).join('')}</row>`).join('')}</sheetData></worksheet>`),
 })).toString('base64');}
type Mode='normal'|'wrong-owner'|'capacity'|'delay'|'delay-401';
async function fixture(page:Page,mode:Mode='normal'){
 const calls:{path:string;method:string;body:unknown;csrf?:string}[]=[],headers={'access-control-allow-origin':consoleOrigin,'access-control-allow-credentials':'true','access-control-allow-headers':'Content-Type, X-CSRF-Token','access-control-allow-methods':'GET,POST,OPTIONS'};let delayed:Route|null=null,loggedOut=false;
 const reply=(route:Route,value:unknown,status=200)=>route.fulfill({status,json:value,headers});
 const response=(body:{selection:{mode:string;jobIds?:string[]};format:'csv'|'xlsx'})=>{const selected=body.selection.mode==='selected'?jobs.filter(row=>body.selection.jobIds?.includes(row.id)):jobs,counts=Object.fromEntries(states.map(status=>[status,selected.filter(row=>row.status===status).length]));return {...envelope,actorId:mode==='wrong-owner'?jobs[0].id:actorId,selection:body.selection,format:body.format,filename:'zentra-sync-issues.'+body.format,rows:selected.length,rowUnit:'sync_job',counts,recordsChanged:false,formulaCellsEscaped:true,...(body.format==='csv'?{csv:csvFixture(selected)}:{base64:workbook(selected)})};};
 await page.route(`${apiBase}/**`,async route=>{
  if(await unavailableLocalBackups(route,apiBase,new URL(page.url()).origin))return;if(await syntheticCompanyProfile(route,apiBase,new URL(page.url()).origin))return;
  const request=route.request(),path=new URL(request.url()).pathname.replace('/api','');if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
  if(path==='/sync/failures')return reply(route,{...envelope,total:jobs.length,items:jobs,hasMore:false,selectionLimit:300,reportLimit:10000});
  if(path==='/sync/failures/export'){const body=request.postDataJSON();calls.push({path,method:request.method(),body,csrf:request.headers()['x-csrf-token']});if(mode==='delay'||mode==='delay-401'){delayed=route;return;}if(mode==='capacity')return reply(route,{message:'Sorunlu iş sayısı 10.001; 10.000 sınırı aşılıyor. Kayıtlar kesilmedi.'},400);return reply(route,response(body));}
  if(path==='/auth/logout'){loggedOut=true;calls.push({path,method:request.method(),body:request.postDataJSON()});return reply(route,{ok:true});}
  if(path==='/auth/me'&&loggedOut)return reply(route,{message:'Synthetic session ended'},401);
  if(request.method()!=='GET'){calls.push({path,method:request.method(),body:request.postData()});return reply(route,{message:'Unexpected synthetic mutation'},400);}
  const responses:Record<string,unknown>={
   '/auth/status':{setupRequired:false},'/auth/me':{user:{id:actorId,email:'reports@example.invalid',name:'Report fixture',role:'operator',capabilities:[]},csrfToken:'synthetic-report-csrf'},
   '/dashboard':{products:0,variants:0,stockUnits:0,availableUnits:0,openIssues:0,pendingJobs:0},'/settings/status':{environment:'local',payment:{mode:'test'},trendyol:{configured:false,writesEnabled:false}},'/sync/jobs':{items:[]},'/users':{items:[]},
   '/products':{items:[]},'/inventory/movements':{items:[]},'/inventory/issues':{items:[]},'/audit':{items:[]},'/orders':{items:[]},
   '/settings/trendyol/runtime':{companyId,available:false,bindingRequired:true,configurationActionsAllowed:false,identity:null,state:null,queue:{paused:true,counts:{},heartbeat:null,lastSuccess:null}},
   '/inventory/stock':{items:[],total:0,pageCursor:'stock-page',nextCursor:null,asOf:'2026-10-25T23:00:00.000000Z',summary:{variants:0,unavailable:0,suspended:0,deficit:0}},'/orders/review':{items:[],total:0,pageCursor:'orders-page',nextCursor:null,asOf:'2026-10-25T23:00:00.000000Z',summary:{sales:0,statuses:[]}},
  };return reply(route,privateListFixture(path,responses[path])??responses[path]??{message:'Unexpected synthetic read '+path},responses[path]===undefined?404:200);
 });
 return {calls,held:()=>delayed!==null,release:async()=>{const route=delayed;if(!route)return;delayed=null;await reply(route,mode==='delay-401'?{message:'Synthetic old session expired'}:response(route.request().postDataJSON()),mode==='delay-401'?401:200).catch(()=>undefined);}};
}
const panel=(page:Page)=>page.getByRole('region',{name:'Kanal hata raporları'});
async function launch(page:Page){await page.goto('/');await page.getByRole('button',{name:'Senkronizasyon',exact:true}).click();await page.getByText('Hatalı kanal işlemlerini Excel / CSV olarak dışa aktar',{exact:true}).click();await expect(panel(page)).toBeVisible();}

test('all CSV export remains available without publish permission/configuration writes and downloads exact classified jobs',async({page})=>{
 const state=await fixture(page);await launch(page);const downloading=page.waitForEvent('download');await panel(page).getByRole('button',{name:'Tüm sorunlu işleri CSV indir',exact:true}).click();const download=await downloading;expect(download.suggestedFilename()).toBe('zentra-sync-issues.csv');const csv=await readFile((await download.path())!,'utf8');for(const status of states)expect(csv).toContain('"'+status+'"');expect(csv).toContain('"0000003"');expect(state.calls).toEqual([{path:'/sync/failures/export',method:'POST',body:{selection:{mode:'all-failed'},format:'csv'},csrf:'synthetic-report-csrf'}]);await expect(panel(page).getByRole('status')).toContainText('6 iş satırlık rapor hazırlandı');await expect(panel(page).getByRole('status')).toContainText('Belirsiz: 1');
});
test('independent read-only picker exports only selected jobs as native XLSX and preserves leading zero barcodes',async({page})=>{
 const state=await fixture(page);await launch(page);await panel(page).getByRole('button',{name:'Rapor seçimini yenile'}).click();await expect(panel(page).getByRole('checkbox')).toHaveCount(6);await panel(page).getByRole('checkbox').nth(3).check();await panel(page).getByRole('checkbox').nth(5).check();const downloading=page.waitForEvent('download');await panel(page).getByRole('button',{name:'Seçili 2 işi Excel indir',exact:true}).click();const download=await downloading;expect(download.suggestedFilename()).toBe('zentra-sync-issues.xlsx');const files=unzipSync(await readFile((await download.path())!)),xml=strFromU8(files['xl/worksheets/sheet1.xml']);expect(xml).toContain(jobs[3].id);expect(xml).toContain(jobs[5].id);expect(xml).not.toContain(jobs[0].id);expect(xml).toContain('0000003');expect(state.calls[0].body).toEqual({selection:{mode:'selected',jobIds:[jobs[3].id,jobs[5].id]},format:'xlsx'});await expect(panel(page).getByRole('status')).toContainText('2 iş satırlık');
});
test('over-cap report shows an explicit error and never offers a truncated file',async({page})=>{
 const state=await fixture(page,'capacity'),downloads:string[]=[];page.on('download',file=>downloads.push(file.suggestedFilename()));await launch(page);await panel(page).getByRole('button',{name:'Tüm sorunlu işleri Excel indir'}).click();await expect(panel(page).getByRole('alert')).toContainText('10.001');await expect(panel(page).getByRole('alert')).toContainText('Kayıtlar kesilmedi');expect(downloads).toEqual([]);expect(state.calls).toHaveLength(1);
});
test('wrong-actor success is rejected before any report download',async({page})=>{
 await fixture(page,'wrong-owner');const downloads:string[]=[];page.on('download',file=>downloads.push(file.suggestedFilename()));await launch(page);await panel(page).getByRole('button',{name:'Tüm sorunlu işleri CSV indir'}).click();await expect(panel(page).getByRole('alert')).toContainText('bu firma veya kullanıcı');expect(downloads).toEqual([]);await expect(panel(page).getByRole('status')).toHaveCount(0);
});
test('late report response after leaving the view cannot download or populate the next view',async({page})=>{
 const state=await fixture(page,'delay'),downloads:string[]=[];page.on('download',file=>downloads.push(file.suggestedFilename()));await launch(page);await panel(page).getByRole('button',{name:'Tüm sorunlu işleri CSV indir'}).click();await expect.poll(state.held).toBe(true);await page.getByRole('button',{name:'Satışlar',exact:true}).click();await expect(panel(page)).toHaveCount(0);await state.release();await expect(page.getByRole('heading',{name:'Siparişlerin tek görünümü.',exact:true})).toBeVisible();await page.waitForTimeout(150);expect(downloads).toEqual([]);expect(state.calls).toHaveLength(1);
});
test('late unauthorized export from a retired session cannot create a download or overwrite login',async({page})=>{
 const state=await fixture(page,'delay-401'),downloads:string[]=[];page.on('download',file=>downloads.push(file.suggestedFilename()));await launch(page);await panel(page).getByRole('button',{name:'Tüm sorunlu işleri CSV indir'}).click();await expect.poll(state.held).toBe(true);await page.getByRole('button',{name:'Çıkış',exact:true}).click();await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();await state.release();await page.waitForTimeout(150);expect(downloads).toEqual([]);await expect(page.getByRole('button',{name:'Giriş yap',exact:true})).toBeVisible();expect(state.calls.map(call=>call.path)).toEqual(['/sync/failures/export','/auth/logout']);
});
test('mobile selection keeps the six distinct states visible without horizontal page overflow',async({page})=>{
 await page.setViewportSize({width:390,height:844});await fixture(page);await launch(page);await panel(page).getByRole('button',{name:'Rapor seçimini yenile'}).click();await expect(panel(page).getByRole('checkbox')).toHaveCount(6);for(const [index,label]of labels.entries()){const row=panel(page).getByRole('checkbox').nth(index).locator('..');await expect(row).toBeVisible();await expect(row).toContainText(label);}await panel(page).getByRole('button',{name:'Bu listedeki 6 sorunlu işi seç'}).click();await expect(panel(page).getByRole('button',{name:'Seçili 6 işi Excel indir'})).toBeEnabled();expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth+1)).toBe(true);
});
