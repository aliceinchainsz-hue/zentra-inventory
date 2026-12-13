import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import ts from 'typescript';
import {createElement,type ReactNode} from 'react';
import type {VariantDraft} from '../lib/variant-draft.ts';
import type {PriceSelection} from '../lib/price-contract.ts';
const require=createRequire(import.meta.url),{renderToStaticMarkup}=require('react-dom/server') as {renderToStaticMarkup:(value:ReactNode)=>string};
async function component(name:string){
 let code=ts.transpileModule(readFileSync(new URL('../app/'+name+'.tsx',import.meta.url),'utf8'),{compilerOptions:{jsx:ts.JsxEmit.ReactJSX,module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}}).outputText;
 code=code.replace(/(['"])(react(?:\/jsx-runtime)?|\.\.\/lib\/[a-z-]+)\1/g,(_all,_quote,path:string)=>JSON.stringify(path.startsWith('react')?pathToFileURL(require.resolve(path)).href:new URL(path+'.ts',new URL('../app/',import.meta.url)).href));
 return import('data:text/javascript;base64,'+Buffer.from(code).toString('base64'));
}
const price=await component('platform-price-editor'),variant=await component('variant-create'),managed=await component('managed-channels');
const base:VariantDraft={sku:'',barcode:'',price:'100',listPrice:'120',vat:'10',origin:'TR',options:[{key:'color',value:'Mavi'},{key:'size',value:'M'}]};
test('managed variant code is unique and remains permanent across option edits and a restored draft',()=>{
 const first=variant.managedVariantDraft(base,'MODEL-1') as VariantDraft,second=variant.managedVariantDraft(base,'MODEL-1') as VariantDraft;
 assert.match(first.barcode,/^ZI-[A-F0-9]{32}$/);assert.notEqual(first.barcode,second.barcode);assert.equal(first.sku,'MODEL-1-MAVI-M');
 const changed=variant.managedVariantDraft({...first,options:[{key:'Renk',value:'Kırmızı'},{key:'Beden',value:'L'}]},'MODEL-1') as VariantDraft;
 assert.equal(changed.barcode,first.barcode);assert.equal(changed.sku,'MODEL-1-K-RM-Z-L');assert.equal((variant.managedVariantDraft(JSON.parse(JSON.stringify(changed)),'MODEL-1') as VariantDraft).barcode,first.barcode);
 assert.equal(base.barcode,'');
});
test('managed shared price request ignores hidden channel values while legacy prices remain independent',()=>{
 const draft={web:'149,90',webList:'159,90',trendyol:'bogus hidden old input',trendyolList:'also ignored'};
 assert.deepEqual(price.platformEditorIntent(draft,true),{websitePriceCents:14990,websiteListPriceCents:15990,trendyolPriceCents:14990,trendyolListPriceCents:15990});
 assert.deepEqual(price.platformEditorIntent({...draft,webList:'',trendyol:'179,90',trendyolList:'189,90'},false),{websitePriceCents:14990,websiteListPriceCents:14990,trendyolPriceCents:17990,trendyolListPriceCents:18990});
 assert.throws(()=>price.platformEditorIntent({...draft,web:'invalid'},true));
});
test('real price component renders exactly two managed shared inputs and four legacy channel inputs',()=>{
 const v={id:'33333333-3333-4333-8333-333333333333',sku:'TEST',barcode:'ZI-'+('A'.repeat(32)),options:{color:'Mavi'},version:1,priceCents:10000,listPriceCents:12000,trendyolPriceCents:10000,trendyolListPriceCents:12000,origin:'TR',vatRate:10,balance:2,reserved:0,safety:0,allocated:0,available:2};
 const selected:PriceSelection={actorId:'11111111-1111-4111-8111-111111111111',product:{id:'22222222-2222-4222-8222-222222222222',name:'Sentetik ürün',description:'Sentetik yerel UI testi',brand:'Sentetik',category:'Elbise',modelCode:'TEST',status:'active',images:[],websitePublished:true,version:1,managedNewProduct:true,variants:[v]},variant:v,trigger:null};
 const props={selection:selected,scope:'synthetic',onClose(){},async onConfirmed(){},onSessionExpired(){}};
 const html=renderToStaticMarkup(createElement(price.PlatformPriceEditor,props));assert.equal((html.match(/<input/g)||[]).length,2);assert.match(html,/Ortak satış fiyatı/);assert.match(html,/dış sonuç doğrulanmadan/);assert.doesNotMatch(html,/Fiyatlar ayrı/);
 const legacy=renderToStaticMarkup(createElement(price.PlatformPriceEditor,{...props,selection:{...selected,product:{...selected.product,managedNewProduct:false}}}));assert.equal((legacy.match(/<input/g)||[]).length,4);assert.match(legacy,/Fiyatlar ayrı/);
});
test('managed status recognizes local-only and website-only without claiming an external success',()=>{
 const row={id:'11111111-1111-4111-8111-111111111111',name:'Synthetic',model_code:'SYN',status:'local_only',last_error:null};
 for(const state of ['local_only','website_only','pending','succeeded','unknown'])assert.equal(managed.readManagedChannelsStatus({enabled:true,items:[{...row,status:state}]}).items[0].status,state);
 assert.doesNotMatch(managed.managedChannelMessage('local_only',null),/dış okuma doğrulandı/);assert.doesNotMatch(managed.managedChannelMessage('website_only',null),/dış okuma doğrulandı/);
 assert.match(managed.managedChannelMessage('pending',null),/yayında sayılmaz/);assert.match(managed.managedChannelMessage('succeeded',null),/dış okuma doğrulandı/);assert.equal(managed.managedChannelMessage('succeeded','Synthetic read mismatch'),'Synthetic read mismatch');
 for(const invalid of [null,{enabled:true,items:[{...row,status:'invented-success'}]},{enabled:true,items:[{...row,id:'wrong-product'}]},{enabled:true,items:[{...row,last_error:{secret:'not accepted'}}]}])assert.throws(()=>managed.readManagedChannelsStatus(invalid));
});

test('managed queue status exposes only known current controls and rejects an unbound action scope',()=>{
 const id='11111111-1111-4111-8111-111111111111',job='22222222-2222-4222-8222-222222222222',actor='33333333-3333-4333-8333-333333333333';
 const row={id,name:'Synthetic',model_code:'SYN',status:'cancelled',last_error:null,job_id:job,job_status:'cancelled',canRetry:true,canCancel:false,reason:null};
 assert.equal(managed.readManagedChannelsStatus({enabled:true,configurationActionsAllowed:true,actorId:actor,companyId:id,items:[row]}).items[0].canRetry,true);
 assert.throws(()=>managed.readManagedChannelsStatus({enabled:true,configurationActionsAllowed:true,items:[row]}));
 for(const change of [{job_id:'other'},{job_status:'invented'},{canRetry:'yes'},{reason:{secret:true}}])assert.throws(()=>managed.readManagedChannelsStatus({enabled:true,items:[{...row,...change}]}));
 assert.doesNotMatch(managed.managedChannelMessage('cancelled',null),/dış okuma doğrulandı/);
});

test('managed queue journal stays with its exact actor, firm, sorted selection and opaque key',async()=>{
 const actorId='11111111-1111-4111-8111-111111111111',companyId='22222222-2222-4222-8222-222222222222',key='33333333-3333-4333-8333-333333333333',ids=['44444444-4444-4444-8444-444444444444','55555555-5555-4555-8555-555555555555'];
 const body={ids},p={format:'managed-job-operation-v1',actorId,companyId,action:'cancel',key,body,requestHash:await managed.managedOperationHash(body)};
 assert.equal(managed.readManagedPending(JSON.parse(JSON.stringify(p)),actorId,companyId).key,key);
 for(const change of [{actorId:companyId},{companyId:actorId},{action:'publish'},{key:'wrong'},{requestHash:'wrong'},{body:{ids:[ids[0],ids[0]]}},{body:{ids:[...ids].reverse()}},{body:{ids:[],all:true}}])assert.throws(()=>managed.readManagedPending({...p,...change},actorId,companyId));
 const result={action:'cancel',idempotencyKey:key,actorId,companyId,requested:2,accepted:1,rejected:1,items:[{id:ids[0],status:'cancelled',message:'Synthetic cancelled'},{id:ids[1],status:'not_eligible',message:'Synthetic stale selection'}],providerContacted:false,recordsDeleted:false};
 assert.equal(managed.readManagedOutcome(result,p).accepted,1);
 for(const change of [{actorId:companyId},{accepted:2},{items:[result.items[0],result.items[0]]},{providerContacted:true},{items:[{...result.items[0],status:'pending'},result.items[1]]}])assert.throws(()=>managed.readManagedOutcome({...result,...change},p));
 assert.equal(managed.readManagedReceipt({state:'unconfirmed',action:'cancel',idempotencyKey:key,actorId,companyId},p),null);
 assert.equal(managed.readManagedReceipt({state:'committed',action:'cancel',idempotencyKey:key,actorId,companyId,requestHash:p.requestHash,result},p).accepted,1);
 assert.throws(()=>managed.readManagedReceipt({state:'committed',action:'cancel',idempotencyKey:key,actorId,companyId,requestHash:'0'.repeat(64),result},p));
});
