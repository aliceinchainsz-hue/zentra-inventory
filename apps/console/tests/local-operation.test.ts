import test from 'node:test';
import assert from 'node:assert/strict';
import { claimLocalPending,completeLocalPending,localSignature,readLocalPending } from '../lib/local-operation.ts';
import { readPlatformReceipt } from '../lib/platform-prices.ts';
const actor='11111111-1111-4111-8111-111111111111',variant='22222222-2222-4222-8222-222222222222',product='33333333-3333-4333-8333-333333333333';
test('operation journal keeps the original key and stores no form values',async()=>{
 const data=new Map<string,string>();Object.defineProperty(globalThis,'sessionStorage',{configurable:true,value:{getItem:(k:string)=>data.get(k)??null,setItem:(k:string,v:string)=>data.set(k,v),removeItem:(k:string)=>data.delete(k)}});
 const signature=await localSignature('product',actor,'catalog',{name:'Synthetic private form',variants:[{sku:'SYN-ONE'}]}),pending=claimLocalPending('product',actor,'catalog',signature);
 assert.deepEqual(claimLocalPending('product',actor,'catalog',signature),pending);assert.deepEqual(Object.keys(JSON.parse([...data.values()][0])).sort(),['key','signature']);assert.ok(![...data.values()][0].includes('Synthetic'));
 assert.throws(()=>claimLocalPending('product',actor,'catalog','0'.repeat(64)));assert.deepEqual(readLocalPending('product',actor),pending);
 assert.throws(()=>completeLocalPending('product',actor,'catalog',{...pending,key:variant}));completeLocalPending('product',actor,'catalog',pending);assert.equal(data.size,0);
 assert.equal(await localSignature('prices',actor,variant,{a:1,b:2}),await localSignature('prices',actor,variant,{b:2,a:1}));
});
test('price receipt rejects another target, forged unchanged result and inconsistent revision',()=>{
 const before={websitePriceCents:10000,websiteListPriceCents:12000,trendyolPriceCents:15000,trendyolListPriceCents:18000,version:1,productVersion:1};
 const receipt={ok:true,actorId:actor,variantId:variant,productId:product,idempotencyKey:actor,changed:true,before,after:{...before,websitePriceCents:11000,version:2,productVersion:2}};
 assert.equal(readPlatformReceipt(receipt,actor,variant,product,actor).after.websitePriceCents,11000);
 for(const invalid of [{...receipt,variantId:actor},{...receipt,changed:false},{...receipt,after:{...receipt.after,version:1}}])assert.throws(()=>readPlatformReceipt(invalid,actor,variant,product,actor));
});
