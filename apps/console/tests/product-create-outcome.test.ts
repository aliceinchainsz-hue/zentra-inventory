import test from 'node:test';
import assert from 'node:assert/strict';
import { api, ApiError } from '../lib/api.ts';

const id=(n:number)=>'00000000-0000-4000-8000-'+String(n).padStart(12,'0');
const body={name:'Synthetic product',description:'',brand:'ZN',category:'Test',modelCode:'SYN-CREATE',images:[],variants:[{sku:'SYN-SKU',barcode:'000Synthetic',options:{},priceCents:10000,vatRate:10,origin:'TR',initialStock:2}]};
const product=()=>({id:id(1),...body,status:'draft',websitePublished:false,trendyolDesired:false,version:1,createdAt:'2026-10-08T00:00:00.000Z',variants:[{id:id(2),sku:'SYN-SKU',barcode:'000Synthetic',options:{},priceCents:10000,listPriceCents:10000 as number|null,vatRate:10,origin:'TR',balance:2,reserved:0,safety:0,allocated:0,available:2,version:1,suspended:false,trendyolStatus:'not_connected'}]});
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});
test('malformed successful creation responses remain unconfirmed',async t=>{
  const emptyVariants=product();emptyVariants.variants=[];
  const badPrice=product();badPrice.variants[0].priceCents=NaN;
  const duplicate=product();duplicate.variants.push({...duplicate.variants[0]});
  for(const [label,value] of [
    ['negative acknowledgement',{ok:false}],['bare acknowledgement',{ok:true}],['missing product',{}],['id-only',{id:id(1)}],['invalid id',{...product(),id:'not-a-product'}],
    ['missing identity',{...product(),modelCode:undefined}],['different immutable model',{...product(),modelCode:'OTHER'}],['invalid product revision',{...product(),version:0}],
    ['invalid publish flag',{...product(),websitePublished:'false'}],['empty variants',emptyVariants],['missing variant id',{...product(),variants:[{...product().variants[0],id:undefined}]}],
    ['invalid price',badPrice],['duplicate variants',duplicate],['invalid options',{...product(),variants:[{...product().variants[0],options:[]}]}],['array',[product()]],
  ] as const)await t.test(label,async context=>{
    context.mock.method(globalThis,'fetch',async()=>response(value));
    await assert.rejects(api('/products',{method:'POST',body,idempotencyKey:'synthetic-key'}),error=>error instanceof ApiError&&error.status===0&&error.code==='AMBIGUOUS_PRODUCT_CREATE_OUTCOME');
  });
});
test('current valid creation detail is accepted without comparing mutable values to the original form',async context=>{
  const current=product();current.name='Later edited name';current.description='Later metadata';current.status='archived';current.websitePublished=false;current.version=9;
  current.variants[0]={...current.variants[0],sku:'LATER-SKU',priceCents:13000,listPriceCents:null,balance:-2,available:0,version:8};
  context.mock.method(globalThis,'fetch',async()=>response(current));
  assert.deepEqual(await api('/products',{method:'POST',body,idempotencyKey:'synthetic-key'}),current);
});
test('ordinary first creation accepts the unchanged full product DTO',async context=>{
  context.mock.method(globalThis,'fetch',async()=>response(product()));assert.deepEqual(await api('/products',{method:'POST',body,idempotencyKey:'synthetic-key'}),product());
});
test('definite creation rejection preserves status and code',async t=>{
  for(const status of [400,401,403,409])await t.test(String(status),async context=>{
    context.mock.method(globalThis,'fetch',async()=>response({message:'Synthetic rejection',code:'CREATE_REJECTED'},status));
    await assert.rejects(api('/products',{method:'POST',body}),error=>error instanceof ApiError&&error.status===status&&error.code==='CREATE_REJECTED');
  });
});
test('GET and unrelated product writes retain their separate contracts',async context=>{
  context.mock.method(globalThis,'fetch',async()=>response({ok:true}));
  for(const [path,method] of [['/products','GET'],['/products/'+id(1)+'/publish','POST'],['/products/'+id(1)+'/archive','POST'],['/auth/logout','POST']])assert.deepEqual(await api(path,{method}),{ok:true});
});
