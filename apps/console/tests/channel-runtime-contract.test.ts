import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {operationBody,operationHash,operationOutcome,operationPath,operationReceipt,pendingOperation,runtimeStatus,type ChannelPending} from '../lib/channel-runtime-contract.ts';
const company='a7cb1858-1e5d-4a1d-a682-9d3f5d9cd3dd',actor='10000000-0000-4000-8000-000000000099',key='10000000-0000-4000-8000-000000000088';
const body={version:0,environment:'stage',sellerId:'123',reviewedPermanentBinding:true};
const hash=createHash('sha256').update('{"environment":"stage","reviewedPermanentBinding":true,"sellerId":"123","version":0}').digest('hex');
const pending:ChannelPending={format:'channel-operation-v1',companyId:company,actorId:actor,operation:'binding',key,body,requestHash:hash};
const receipt={version:1,companyId:company,environment:'stage',sellerId:'123',created:true,restartRequired:true,providerContacted:false,writesEnabled:false};
const metadata={available:false,bindingRequired:true,identity:null,state:null,queue:{paused:false,counts:{pending:2},heartbeat:null,lastSuccess:null}};
test('runtime metadata defaults to read-only configuration and rejects a foreign tenant',()=>{
 assert.equal(runtimeStatus(metadata,company).configurationActionsAllowed,false);
 assert.equal(runtimeStatus({...metadata,configurationActionsAllowed:true},company).configurationActionsAllowed,true);
 assert.throws(()=>runtimeStatus({...metadata,bindingRequired:false,identity:{companyId:actor,environment:'stage',sellerId:'123'}},company));
 assert.throws(()=>runtimeStatus({...metadata,available:true},company));
 assert.throws(()=>runtimeStatus({...metadata,queue:{...metadata.queue,lastSuccess:'bad-date'}},company));
});
test('operation journals never accept credentials, arbitrary paths or altered permanent account intent',()=>{
 assert.deepEqual(operationBody('binding',body),body);assert.throws(()=>operationBody('binding',{...body,apiSecret:'synthetic-never-retain'}));
 assert.throws(()=>operationBody('binding',{...body,reviewedPermanentBinding:false}));assert.throws(()=>operationPath('https://foreign.invalid' as never));
 assert.throws(()=>operationBody('runtime-authorize',{version:0,readsEnabled:false,writesEnabled:true,ordersEnabled:false,reviewedAccount:true,reviewedExternalAccess:true,reviewedLiveWrites:true,reviewedOrderStockEffects:false}));
});
test('canonical request hash agrees with persisted server intent despite field ordering',async()=>{assert.equal(await operationHash(body),hash);assert.equal(await operationHash({sellerId:'123',reviewedPermanentBinding:true,environment:'stage',version:0}),hash);});
test('pending ownership and read-only receipt require exact actor, firm, key and intent hash',()=>{
 assert.deepEqual(pendingOperation(pending,actor,company),pending);
 assert.throws(()=>pendingOperation(pending,key,company));assert.throws(()=>pendingOperation(pending,actor,key));
 assert.equal(operationReceipt({operation:'binding',key,companyId:company,state:'unconfirmed'},pending),null);
 assert.deepEqual(operationReceipt({operation:'binding',key,companyId:company,state:'committed',requestHash:hash,result:receipt},pending),receipt);
 for(const override of [{key:actor},{companyId:actor},{operation:'runtime-authorize'},{requestHash:'0'.repeat(64)},{result:{...receipt,sellerId:'456'}},{result:{...receipt,providerContacted:true}}])assert.throws(()=>operationReceipt({operation:'binding',key,companyId:company,state:'committed',requestHash:hash,result:receipt,...override},pending));
});
test('batch receipt cannot substitute selected ids, counts or action',()=>{
 const intent:ChannelPending={...pending,operation:'queue-cancel',body:{ids:[key,actor]}};
 const valid={providerContacted:false,recordsDeleted:false,action:'cancel',requested:2,accepted:1,rejected:1,items:[{id:key,status:'cancelled'},{id:actor,status:'not_cancellable'}]};
 assert.deepEqual(operationOutcome(valid,intent),valid);
 for(const override of [{items:[{id:key},{id:key}]},{requested:3},{accepted:2},{action:'retry'},{providerContacted:true}])assert.throws(()=>operationOutcome({...valid,...override},intent));
});
