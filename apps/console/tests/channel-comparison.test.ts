import test from 'node:test';
import assert from 'node:assert/strict';
import {comparisonFields,comparisonOwner,comparisonValue,effectiveComparisonState,readChannelComparison,type ChannelComparisonData,type ChannelComparisonField} from '../lib/channel-comparison.ts';
const owner={companyId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',actorId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',variantId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc'};
const readAt='2026-10-25T23:00:00.000Z',observedAt='2026-10-25T22:59:59.000Z';
export function comparisonFixture():ChannelComparisonData{
 const values:Record<string,number|string|string[]>={websiteSalePrice:10000,websiteListPrice:12000,trendyolSalePrice:15000,trendyolListPrice:17000,trendyolQuantity:5,websiteTitle:'Web title',websiteDescription:'Central description',websiteImages:['/images/source.png'],trendyolTitle:'Market title',trendyolDescription:'Central description',trendyolImages:['/images/source.png']};
 return {format:'zn-channel-comparison-v1',...owner,productId:'dddddddd-dddd-4ddd-8ddd-dddddddddddd',sku:'SYNTHETIC',barcode:'001234',readAt,freshnessSeconds:60,inventory:{balance:20,reserved:4,safety:1,allocatedCapacity:8,awaitingOrders:3,suspended:false,websiteAvailable:7,trendyolTarget:5,allocationShortfall:false},pending:{count:0,kinds:[]},attribution:'not-established',providerContacted:false,inventoryChanged:false,fields:comparisonFields.map(([key,channel,label,unit,resolution])=>{
  const observed=key==='trendyolSalePrice'||key==='trendyolQuantity'?values[key]:null;
  return {key,channel,label,unit,resolution,owner:'Inventory',target:values[key],observed,state:observed===null?'unknown':'match',reason:channel==='website'?'local_source_no_independent_observation':observed===null?'not_observed':'fresh_observation_matches',observedAt:observed===null?null:observedAt,freshness:observed===null?'missing':'fresh',ageSeconds:observed===null?null:1,pendingKinds:[],pendingTarget:null};
 })};
}
const field=(v:ChannelComparisonData,key:string)=>v.fields.find(f=>f.key===key)!;
test('independent price and held-capacity targets validate without copying remote amounts into Inventory',()=>{
 const source=comparisonFixture(),v=readChannelComparison(source,owner);assert.equal(field(v,'websiteSalePrice').target,10000);assert.equal(field(v,'trendyolSalePrice').target,15000);assert.equal(field(v,'trendyolListPrice').observed,null);assert.equal(v.inventory.trendyolTarget,5);assert.equal(v.inventory.websiteAvailable,7);assert.deepEqual(source,comparisonFixture());
});
test('another company, actor, variant, malformed envelope or duplicate field never renders',()=>{
 for(const key of ['companyId','actorId','variantId']){const source=comparisonFixture();(source as unknown as Record<string,unknown>)[key]=source.productId;assert.throws(()=>readChannelComparison(source,owner));}
 for(const patch of [{providerContacted:true},{inventoryChanged:true},{attribution:'manual-change'},{readAt:'today'},{fields:[]}])assert.throws(()=>readChannelComparison({...comparisonFixture(),...patch},owner));
 const source=comparisonFixture();source.fields[10]=source.fields[9];assert.throws(()=>readChannelComparison(source,owner));assert.equal(comparisonOwner(owner.companyId.toUpperCase(),owner.actorId,owner.variantId),comparisonOwner(owner.companyId,owner.actorId,owner.variantId));
});
test('zero observations survive, while inconsistent stock math cannot claim a target',()=>{
 const v=comparisonFixture();v.inventory.suspended=true;v.inventory.websiteAvailable=0;v.inventory.trendyolTarget=0;const q=field(v,'trendyolQuantity');q.target=0;q.observed=0;assert.equal(field(readChannelComparison(v,owner),'trendyolQuantity').observed,0);assert.equal(v.inventory.allocatedCapacity,8);
 for(const patch of [{trendyolTarget:4},{websiteAvailable:8},{allocationShortfall:true}])assert.throws(()=>readChannelComparison({...comparisonFixture(),inventory:{...comparisonFixture().inventory,...patch}},owner));
 assert.equal(comparisonValue(0,'units'),'0');assert.equal(comparisonValue(null,'units'),'Gözlenmedi');
});
test('pending own reduction is shown without releasing held capacity or attributing manual changes',()=>{
 const v=comparisonFixture();v.pending={count:1,kinds:['allocation_reduce']};const q=field(v,'trendyolQuantity');Object.assign(q,{state:'pending',reason:'own_operation_pending',observed:0,pendingKinds:['allocation_reduce'],pendingTarget:1});
 const actual=readChannelComparison(v,owner);assert.equal(field(actual,'trendyolQuantity').state,'pending');assert.equal(actual.inventory.allocatedCapacity,8);assert.equal(actual.inventory.trendyolTarget,5);assert.equal(effectiveComparisonState(q,Date.parse(readAt)+120000),'pending');
 const bad=structuredClone(v);field(bad,'trendyolQuantity').state='different';assert.throws(()=>readChannelComparison(bad,owner));
 const other=structuredClone(v);other.pending.kinds=['price'];assert.throws(()=>readChannelComparison(other,owner));
});
test('fresh equality expires in an open page and stale/future/invalid observations cannot claim a conflict',()=>{
 const v=comparisonFixture(),q=field(v,'trendyolQuantity');assert.equal(effectiveComparisonState(q,Date.parse(observedAt)+60000),'match');assert.equal(effectiveComparisonState(q,Date.parse(observedAt)+60001),'unknown');
 for(const patch of [{observedAt:'2026-10-25T23:00:01.000Z'},{ageSeconds:3},{freshness:'stale'},{observed:null}]){const bad=structuredClone(v);Object.assign(field(bad,'trendyolQuantity'),patch);assert.throws(()=>readChannelComparison(bad,owner));}
 const stale=structuredClone(v);Object.assign(field(stale,'trendyolQuantity'),{observed:0,observedAt:'2026-10-25T22:58:00.000Z',ageSeconds:120,freshness:'stale',state:'unknown',reason:'observation_stale'});assert.equal(field(readChannelComparison(stale,owner),'trendyolQuantity').state,'unknown');
});
test('content observations are partial and processed photo paths never claim proven external edits',()=>{
 const v=comparisonFixture();Object.assign(field(v,'trendyolImages'),{observed:['processed/image.webp'],observedAt,ageSeconds:1,freshness:'fresh',reason:'provider_image_representation_requires_review'});
 const actual=readChannelComparison(v,owner);assert.equal(field(actual,'trendyolImages').state,'unknown');assert.equal(field(actual,'trendyolTitle').observed,null);assert.deepEqual(field(actual,'trendyolImages').observed,['processed/image.webp']);
 const bad=structuredClone(v);field(bad,'trendyolImages').state='different';assert.throws(()=>readChannelComparison(bad,owner));
 const forged=structuredClone(v);field(forged,'websiteTitle').observed='Other remote';assert.throws(()=>readChannelComparison(forged,owner));
});
test('labels are local and price/list/source/time constraints reject forged receipts',()=>{
 const v=comparisonFixture();field(v,'trendyolSalePrice').label='Forged label';assert.equal(field(readChannelComparison(v,owner),'trendyolSalePrice').label,'Trendyol satış fiyatı');
 for(const [key,patch] of [['trendyolListPrice',{observed:17000,observedAt,ageSeconds:1,freshness:'fresh',state:'match',reason:'fresh_observation_matches'}],['websiteSalePrice',{target:-1}],['trendyolQuantity',{pendingTarget:1}],['trendyolTitle',{target:{raw:'provider body'}}]] as [string,Partial<ChannelComparisonField>][]) {const bad=structuredClone(v);Object.assign(field(bad,key),patch);assert.throws(()=>readChannelComparison(bad,owner));}
});
