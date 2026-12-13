import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError } from '../lib/api.ts';
import { issueResolutionOutcomeMatches } from '../lib/inventory-outcome.ts';

const path='/inventory/issues/00000000-0000-4000-8000-000000000010/resolve';
const body={reason:'Synthetic stock issue resolution'};
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});

test('stock issue resolution cannot be confirmed by a negative or missing acknowledgement',async t=>{
  for(const [label,value] of [['negative',{ok:false}],['missing',{}],['text',{ok:'true'}],['array',[]],['wrong envelope',{result:{ok:true}}]] as const) await t.test(label,async context=>{
    context.mock.method(globalThis,'fetch',async()=>response(value));
    await assert.rejects(api(path,{method:'POST',body,idempotencyKey:'synthetic-same-resolution-key'}),error=>error instanceof ApiError&&error.status===0&&error.code==='AMBIGUOUS_INVENTORY_OUTCOME');
  });
});

test('only the existing strict reason command can be confirmed by a success receipt',()=>{
  for(const reason of ['x'.repeat(10),'x'.repeat(500),'  '+body.reason+'  ']) assert.equal(issueResolutionOutcomeMatches({reason},{ok:true}),true);
  for(const input of [null,[],{}, {reason:null},{reason:9},{reason:'x'.repeat(9)},{reason:'x'.repeat(501)},{reason:' '.repeat(10)},{...body,quantity:3}])
    assert.equal(issueResolutionOutcomeMatches(input,{ok:true}),false);
});

test('the frozen true-only acknowledgement is accepted without invented target, stock or audit fields',async context=>{
  context.mock.method(globalThis,'fetch',async()=>response({ok:true}));
  assert.deepEqual(await api(path,{method:'POST',body,idempotencyKey:'synthetic-same-resolution-key'}),{ok:true});
});

test('definite issue conflict and access failures retain their server status and code',async t=>{
  for(const status of [401,403,409]) await t.test(String(status),async context=>{
    context.mock.method(globalThis,'fetch',async()=>response({message:'Synthetic definite rejection',code:'ISSUE_REJECTED'},status));
    await assert.rejects(api(path,{method:'POST',body}),error=>error instanceof ApiError&&error.status===status&&error.code==='ISSUE_REJECTED');
  });
});

test('read-only issue list and unrelated mutation contracts stay unchanged',async context=>{
  context.mock.method(globalThis,'fetch',async()=>response({items:[]}));
  for(const [requestPath,method]of [['/inventory/issues','GET'],[path,'GET'],['/auth/logout','POST'],['/users','POST']])
    assert.deepEqual(await api(requestPath,{method,body:method==='GET'?undefined:{}}),{items:[]});
});
