import test from 'node:test';
import assert from 'node:assert/strict';
import {externalDraft,externalList,acceptedReceipt,moneyInput,externalIntent} from '../lib/external-drafts.ts';
const id=(n:number)=>`00000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const company=id(1),hash='a'.repeat(64);
function draft(){return {id:id(2),companyId:company,source:'trendyol',state:'incomplete',version:1,reviewHash:hash,readyForCatalogue:false,accepted:null,
  observation:{barcode:'000Opaque',modelCode:'990338',stockCode:'Opaque-SKU',channelQuantity:null,salePriceCents:22000,listPriceCents:25000,customerPriceCents:19900},
  catalogue:{modelCode:'990338',stockCode:'Opaque-SKU',title:'Fixture',description:'',brand:'ZN',category:'Gömlek',color:null,size:null,origin:'TR',vatRate:10,salePriceCents:22000,listPriceCents:25000,images:[]},wholesalePriceCents:null,costCents:null,missing:['cost','wholesalePrice','warehouseCount']};}
test('draft ownership and target identity are required; price/stock unknowns stay unknown',()=>{
  assert.equal(externalDraft(draft(),company,id(2)).observation.channelQuantity,null);
  assert.throws(()=>externalDraft({...draft(),companyId:id(9)},company));assert.throws(()=>externalDraft(draft(),company,id(9)));
  assert.throws(()=>externalList({companyId:company,readAvailable:true,items:[{...draft(),companyId:id(9)}]},company));
  assert.throws(()=>externalDraft({...draft(),variantOptionsConflict:'false'},company));
  assert.equal(externalDraft({...draft(),variantOptionsConflict:true},company).variantOptionsConflict,true);
  assert.equal(moneyInput(''),null);assert.equal(moneyInput('0',true),0);assert.throws(()=>moneyInput('0'));assert.throws(()=>moneyInput('12,001'));
  assert.deepEqual(externalIntent({version:1,productVersion:4,reviewHash:hash,companyId:company}),{reviewHash:hash,companyId:company});
});
test('accepted receipt requires exact firm, draft, review and zero-stock snapshot',()=>{
  const d=externalDraft(draft(),company),body={mode:'existing-product',productId:id(3),reviewHash:hash};
  const receipt={ok:true,companyId:company,draftId:id(2),productId:id(3),variantId:id(4),reviewHash:hash,state:'accepted-local',stockBalanceAtAcceptance:0,warehouseCountPending:true,version:2};
  assert.deepEqual(acceptedReceipt(receipt,d,body),{productId:id(3),variantId:id(4)});
  for(const wrong of [{companyId:id(9)},{draftId:id(9)},{reviewHash:'b'.repeat(64)},{stockBalanceAtAcceptance:900},{warehouseCountPending:false},{productId:id(9)}])assert.throws(()=>acceptedReceipt({...receipt,...wrong},d,body));
});
