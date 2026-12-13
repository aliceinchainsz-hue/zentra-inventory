import test from 'node:test';
import assert from 'node:assert/strict';
import {chooseManagedStock,verifySubmittedCreate} from '../src/managed-sync-evidence.js';
import {ManagedOrderService} from '../src/managed-orders.js';
import {ManagedChannelWorker} from '../src/managed-channel-worker.js';
import {TrendyolError} from '../src/channels/index.js';
import type {Db} from '../src/db.js';
import type {ChannelRuntimePort} from '../src/channel-runtime-port.js';

const row=(barcode:string,quantity:number)=>({barcode,stock:{quantity}});
test('stale 10→4 pauses only the affected variant, then waits until fresh before restoring 4',()=>{
 const target=[{barcode:'a',quantity:4},{barcode:'b',quantity:2}],ten=[row('a',10),row('b',2)],zero=[row('a',0),row('b',2)];
 assert.deepEqual(chooseManagedStock(target,ten,false),{kind:'write',items:[{barcode:'a',quantity:0}],provisional:true});
 assert.deepEqual(chooseManagedStock(target,zero,false),{kind:'wait'});
 assert.deepEqual(chooseManagedStock(target,zero,true),{kind:'write',items:[{barcode:'a',quantity:4}],provisional:false});
 assert.deepEqual(chooseManagedStock(target,[row('a',4),row('b',2)],false),{kind:'match'});
});
test('stale variant stop cannot be blocked by a positive sibling or cause another increase',()=>{
 const target=[{barcode:'a',quantity:0},{barcode:'b',quantity:3}];
 assert.deepEqual(chooseManagedStock(target,[row('a',5),row('b',3)],false),{kind:'write',items:[{barcode:'a',quantity:0}],provisional:false});
 assert.deepEqual(chooseManagedStock(target,[row('a',5),row('b',1)],false),{kind:'write',items:[{barcode:'a',quantity:0}],provisional:true});
 assert.deepEqual(chooseManagedStock([{barcode:'a',quantity:4}],[row('a',2)],false),{kind:'wait'});
 assert.throws(()=>chooseManagedStock(target,[row('a',3)],true));
 assert.throws(()=>chooseManagedStock(target,[row('a',3),row('a',7),row('b',3)],true));
});
const barcode='ZI-00000000000040008000000000000001',images=[{url:'https://images.example.com/item.jpg'}];
const item={barcode,quantity:0,title:'Local',description:'Local description',salePrice:1,listPrice:2,images};
const remote={contentId:3,productMainId:'M',title:item.title,description:item.description,images:[images[0].url],variants:[{supplierId:'123',barcode}]};
const observed={barcode,price:{salePrice:1,listPrice:2},stock:{quantity:0}};
test('create evidence covers actual fields and every newly created variant',()=>{
 assert.equal(verifySubmittedCreate([item],[remote],[observed]),true);
 for(const r of [{...remote,title:'wrong'},{...remote,description:''},{...remote,images:[]},{...remote,variants:[]}])assert.equal(verifySubmittedCreate([item],[r],[observed]),false);
 for(const pr of [{...observed,price:{salePrice:99,listPrice:100}},{...observed,price:{salePrice:1}},{...observed,stock:{quantity:7}}])assert.equal(verifySubmittedCreate([item],[remote],[pr]),false);
 assert.equal(verifySubmittedCreate([item,{...item,barcode:'new'}],[remote],[observed]),false);
});
test('accepted batch with wrong provider price or title never advances to approved/synced; matching evidence does',async()=>{
 for(const [r,price,expected] of [[remote,observed,'pending'],[{...remote,title:'wrong'},observed,'manual_review'],[remote,{...observed,price:{salePrice:99,listPrice:99}},'manual_review']] as const){
  const states:string[]=[],sql:string[]=[];const db={query:async(q:string,args:unknown[])=>{sql.push(q);if(q.includes('SET status=$3'))states.push(String(args[2]));return{rows:[],rowCount:1};},tx:async(fn:Function)=>fn(db)};
  const w=new ManagedChannelWorker(db as unknown as Db,{identity:{sellerId:'123'}} as ChannelRuntimePort);
  await Reflect.get(w,'verifyCreate').call(w,{id:'j',lease_token:'l',dispatch_payload:{after:{barcodes:[barcode]},items:[item]}},{product:{id:'p',model_code:'M',observed_snapshot:{}}},{getApprovedProducts:async()=>({content:[r]}),getInventoryAndPrice:async()=>({content:[{variants:[price]}]})});
  assert.deepEqual(states,[expected]);assert.equal(sql.some(q=>q.includes('SET provider_approved_at')),expected==='pending');
 }
});
test('transient verification failure retains the post-create marker and only schedules another read',async()=>{
 for(const code of ['READ_TIMEOUT','NETWORK_ERROR','RATE_LIMITED','UPSTREAM_UNAVAILABLE'] as const){
  const calls:{q:string,a:unknown[]}[]=[];const db={query:async(q:string,a:unknown[])=>{calls.push({q,a});return{rowCount:1}}};const w=new ManagedChannelWorker(db as unknown as Db,{} as ChannelRuntimePort);
  await Reflect.get(w,'fail').call(w,{id:'j',lease_token:'l',phase:'verify-create',dispatch_token:'previous',batch_id:null,attempts:4},new TrendyolError(code,'test'));
  assert.equal(calls.length,1);assert.equal(calls[0].a[2],'verifying');assert.equal(calls[0].a[4],60);assert.doesNotMatch(calls[0].q,/SET (?:batch_id|dispatch_token|phase)/);
 }
});
test('Cancelled → Created → Shipped remains quarantined; real ingest never debits the stock or overrides accepted identity',async()=>{
 let confirmed='Cancelled',quarantines=0,inventoryWrites=0,flagged=0;const R=(...rows:unknown[])=>({rows,rowCount:rows.length});
 const query=async(q:string,a:unknown[]=[])=>{
  if(q.includes('SELECT v.id,v.barcode'))return R({id:'V',barcode});
  if(q.includes('INSERT INTO managed_order_inbox'))return R({id:'I',status:'pending'});
  if(q.includes('SELECT status FROM managed_order_inbox'))return R({status:'pending'});
  if(q.includes('SELECT * FROM external_orders'))return R({sale_id:'S'});
  if(q.includes('SELECT v.id,m.admitted_at'))return R({id:'V',admitted_at:new Date(0)});
  if(q.includes('SELECT b.*,v.product_id'))return R({variant_id:'V',balance:4,reserved:0,safety:0,allocated:0,version:1,product_id:'p'});
  if(q.includes('SELECT * FROM managed_order_lines'))return R({external_line_id:'E',status:confirmed,held_quantity:0,fulfilled_quantity:0,observed_quantity:1,last_modified:1000,barcode});
  if(q.includes('INSERT INTO managed_order_lines'))confirmed=String(a[10]);
  if(q.includes('UPDATE managed_order_lines SET needs_review=true'))flagged++;
  if(q.includes('UPDATE inventory_balances SET balance='))inventoryWrites++;
  if(q.includes('UPDATE managed_order_inbox SET status='))quarantines+=Number(a[1]==='quarantined');
  return R();
 };const db={query,tx:async(fn:Function)=>fn({query})};const svc=new ManagedOrderService(db as unknown as Db);
 for(const [i,status] of ['Created','Shipped'].entries()){const result=await svc.ingestProvider({supplierId:123,orderNumber:'order',shipmentPackageId:'pkg',lastModifiedDate:2000+i,orderDate:99,createdBy:'order-creation',lines:[{lineId:'L',barcode,quantity:1,orderLineItemStatusName:status}]},'123');assert.equal(result.status,'quarantined');}
 assert.equal(confirmed,'Cancelled');assert.equal(quarantines,2);assert.equal(flagged,2);assert.equal(inventoryWrites,0);
});
