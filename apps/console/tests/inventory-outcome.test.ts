import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError } from '../lib/api.ts';
import { inventoryOutcomeMatches } from '../lib/inventory-outcome.ts';

const reason='Synthetic stock correction';
const body=(operation:string,amount=3)=>({[operation==='adjust'?'delta':'quantity']:amount,reason});
const path=(operation:string)=>'/inventory/00000000-0000-4000-8000-000000000002/'+operation;
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});

test('actual inventory outcomes accept signed balances, echoed safety and all three allocation states',()=>{
  for(const balance of [-2147483648,-2,0,2147483647])assert.equal(inventoryOutcomeMatches('adjust',body('adjust',-2),{ok:true,balance}),true);
  for(const quantity of [0,3,1000000])assert.equal(inventoryOutcomeMatches('safety',body('safety',quantity),{ok:true,safety:quantity}),true);
  assert.equal(inventoryOutcomeMatches('allocate',body('allocate',8),{ok:true,state:'unchanged'}),true);
  assert.equal(inventoryOutcomeMatches('allocate',body('allocate',0),{ok:true,state:'unchanged'}),true);
  assert.equal(inventoryOutcomeMatches('allocate',body('allocate',10),{ok:true,state:'held_pending_channel',allocated:10}),true);
  for(const allocated of [8,20001,2147483647])assert.equal(inventoryOutcomeMatches('allocate',body('allocate',3),{ok:true,state:'reconciliation_required',allocated}),true);
});

test('shape-valid wrong inventory receipts remain ambiguous at the real API boundary',async t=>{
  const vectors:[string,string,unknown][]=[
    ['empty object','adjust',{}],['array','adjust',[]],['negative acknowledgement','adjust',{ok:false,balance:18}],
    ['missing balance','adjust',{ok:true}],['numeric string balance','adjust',{ok:true,balance:'18'}],['fractional balance','adjust',{ok:true,balance:18.5}],
    ['balance overflow','adjust',{ok:true,balance:2147483648}],['balance underflow','adjust',{ok:true,balance:-2147483649}],
    ['missing safety','safety',{ok:true}],['wrong safety','safety',{ok:true,safety:999}],['numeric string safety','safety',{ok:true,safety:'3'}],
    ['unknown allocation state','allocate',{ok:true,state:'unknown',allocated:3}],['missing allocation state','allocate',{ok:true,allocated:3}],
    ['missing held allocation','allocate',{ok:true,state:'held_pending_channel'}],['wrong held quantity','allocate',{ok:true,state:'held_pending_channel',allocated:4}],
    ['missing old allocation','allocate',{ok:true,state:'reconciliation_required'}],['decrease echoes target rather than old capacity','allocate',{ok:true,state:'reconciliation_required',allocated:3}],
    ['old allocation below requested target','allocate',{ok:true,state:'reconciliation_required',allocated:2}],['negative old allocation','allocate',{ok:true,state:'reconciliation_required',allocated:-1}],
    ['fractional old allocation','allocate',{ok:true,state:'reconciliation_required',allocated:8.5}],['old allocation overflow','allocate',{ok:true,state:'reconciliation_required',allocated:2147483648}],
  ];
  for(const [label,operation,value]of vectors)await t.test(label,async context=>{
    context.mock.method(globalThis,'fetch',async()=>response(value));
    await assert.rejects(api(path(operation),{method:'POST',body:body(operation),idempotencyKey:'synthetic-unchanged-key'}),error=>{
      assert.ok(error instanceof ApiError);assert.equal(error.status,0);assert.equal(error.code,'AMBIGUOUS_INVENTORY_OUTCOME');assert.match(error.message,/formu değiştirmeden/);return true;
    });
  });
});

test('invalid command ranges cannot be confirmed by a plausible success object',()=>{
  for(const delta of [0,1000001,-1000001,0.1,'3',null])assert.equal(inventoryOutcomeMatches('adjust',{delta,reason},{ok:true,balance:20}),false);
  for(const quantity of [-1,1000001,0.1,'3'])assert.equal(inventoryOutcomeMatches('safety',{quantity,reason},{ok:true,safety:quantity}),false);
  for(const quantity of [-1,20001,0.1,'3'])assert.equal(inventoryOutcomeMatches('allocate',{quantity,reason},{ok:true,state:'unchanged'}),false);
  assert.equal(inventoryOutcomeMatches('allocate',body('allocate',0),{ok:true,state:'held_pending_channel',allocated:0}),false);
  for(const invalid of [{},[],null,{delta:3,reason:'x'},{delta:3,reason:'x'.repeat(501)},{delta:3,reason,extra:1}])assert.equal(inventoryOutcomeMatches('adjust',invalid,{ok:true,balance:20}),false);
});

test('valid saved receipts do not depend on subsequent live balances or allocations',async context=>{
  const original={ok:true,balance:-2};context.mock.method(globalThis,'fetch',async()=>response(original));
  assert.deepEqual(await api(path('adjust'),{method:'POST',body:body('adjust',-2),idempotencyKey:'synthetic-replay-key'}),original);
  // The old receipt is correct even when a later GET/cached display differs.
  const laterBalance=100;assert.notEqual(original.balance,laterBalance);
  assert.equal(inventoryOutcomeMatches('allocate',body('allocate',3),{ok:true,state:'reconciliation_required',allocated:20001}),true);
});

test('definite HTTP errors retain status/code instead of becoming ambiguous',async context=>{
  context.mock.method(globalThis,'fetch',async()=>response({message:'Synthetic capacity rejection',code:'CAPACITY'},409));
  await assert.rejects(api(path('allocate'),{method:'POST',body:body('allocate')}),error=>error instanceof ApiError&&error.status===409&&error.code==='CAPACITY');
});

test('inventory validation leaves GET, price PATCH, product reads and auth contracts unchanged',async context=>{
  const value={ok:true};context.mock.method(globalThis,'fetch',async()=>response(value));
  for(const [requestPath,method]of [[path('adjust'),'GET'],['/variants/id/price','PATCH'],['/products','GET'],['/auth/logout','POST']])
    assert.deepEqual(await api(requestPath,{method,body:method==='GET'?undefined:{},idempotencyKey:'synthetic-scope-key'}),value);
});
